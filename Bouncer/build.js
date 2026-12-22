import esbuild from 'esbuild';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { generateManifest } from './generate-manifests.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isWatch = process.argv.includes('--watch');
const env = process.argv.includes('--dev') ? 'dev' : 'prod';
// --no-ad: identical to a prod build except the install-conversion landing
// page (and its X/Google pixels) is disabled — for installs that must not
// count as ad conversions (internal testing, side-loads).
const noAd = process.argv.includes('--no-ad');
const targetArg = process.argv.find((a) => a.startsWith('--target='));
const target = targetArg ? targetArg.split('=')[1] : 'chrome';
const apigwArg = process.argv.find((a) => a.startsWith('--apigw='));
// A bare positional arg is shorthand for --apigw=<tag>:
//   npm run build:dev mytag  →  node build.js --dev mytag
const positionalTag = process.argv.slice(2).find((a) => !a.startsWith('-'));
const apigwTag = apigwArg ? apigwArg.split('=')[1] : (positionalTag || process.env.APIGW_TAG || '');

const ENV_KEYS = [
  'BOUNCER_ENV', 'FIREBASE_API_KEY', 'FIREBASE_AUTH_DOMAIN',
  'FIREBASE_PROJECT_ID', 'FIREBASE_STORAGE_BUCKET',
  'FIREBASE_MESSAGING_SENDER_ID', 'FIREBASE_APP_ID',
  'GOOGLE_CLIENT_ID', 'IMBUE_WS_URL',
  'BOUNCER_SIGNIN_DOMAIN',
];

// Keys that must all be present for the Imbue backend (Firebase auth +
// websocket pipeline) to be wired up at build time. When any are missing,
// auth.ts / ws-manager.ts are swapped with no-op stubs so the Firebase SDK
// is fully excluded from the bundle and the extension runs in BYOK / local
// model mode only.
//
// Sign-in flows are target-specific:
//   - Chrome / Firefox: chrome.identity → Google OAuth → GOOGLE_CLIENT_ID
//   - Safari: redirect to BOUNCER_SIGNIN_DOMAIN, which offers Apple and
//     Google buttons. Apple's Services ID is configured server-side in
//     Firebase Console (not exposed to the client), so the build only
//     requires the redirect domain on top of the common Firebase keys.
const IMBUE_KEYS_COMMON = [
  'FIREBASE_API_KEY', 'FIREBASE_AUTH_DOMAIN', 'FIREBASE_PROJECT_ID',
  'FIREBASE_STORAGE_BUCKET', 'FIREBASE_MESSAGING_SENDER_ID',
  'FIREBASE_APP_ID', 'IMBUE_WS_URL',
];
const IMBUE_KEYS_BY_TARGET = {
  chrome: [...IMBUE_KEYS_COMMON, 'GOOGLE_CLIENT_ID'],
  firefox: [...IMBUE_KEYS_COMMON, 'GOOGLE_CLIENT_ID'],
  safari: [...IMBUE_KEYS_COMMON, 'BOUNCER_SIGNIN_DOMAIN'],
};
const IMBUE_KEYS = IMBUE_KEYS_BY_TARGET[target] ?? IMBUE_KEYS_BY_TARGET.chrome;

function loadEnvFile(envName) {
  const envPath = path.join(__dirname, `.env.${envName}`);
  const result = { BOUNCER_ENV: envName };

  // Read from .env file if it exists
  if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, 'utf8').split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIndex = trimmed.indexOf('=');
      if (eqIndex === -1) continue;
      result[trimmed.slice(0, eqIndex).trim()] = trimmed.slice(eqIndex + 1).trim();
    }
  } else {
    console.warn(`Warning: ${envPath} not found. Copy .env.example to .env.${envName} and fill in your values.`);
  }

  // Allow process.env overrides (for CI or Docker)
  for (const key of ENV_KEYS) {
    if (process.env[key]) result[key] = process.env[key];
    else if (!(key in result)) result[key] = '';
  }

  return result;
}

// Optionally pull the backend WS URL from Vault instead of the .env file.
// Usage: `npm run build:dev -- --apigw=MYTAG` (or APIGW_TAG=MYTAG).
// Reads bouncer/generated/APIGW_DOMAIN_<TAG>, which stores a bare domain
// (e.g. abc123xyz.execute-api.us-west-2.amazonaws.com).
function fetchVaultWsUrl(tag) {
  if (!/^[A-Za-z0-9_-]+$/.test(tag)) {
    console.error(`Invalid apigw tag: ${tag}`);
    process.exit(1);
  }
  const vaultPath = `bouncer/generated/APIGW_DOMAIN_${tag.toUpperCase()}`;
  let domain;
  try {
    domain = execFileSync(
      'vault',
      ['kv', 'get', '-mount=secrets', '-field=value', vaultPath],
      { encoding: 'utf8' }
    ).trim();
  } catch (err) {
    console.error(`Failed to read ${vaultPath} from Vault (is the vault CLI installed and logged in?)`);
    console.error(err.stderr?.toString() || err.message);
    process.exit(1);
  }
  if (!domain) {
    console.error(`Vault returned an empty value for ${vaultPath}`);
    process.exit(1);
  }
  // Bare execute-api domains need the API Gateway stage path appended.
  // Full ws(s):// URLs are used as-is (assumed to already include a stage).
  return /^wss?:\/\//.test(domain) ? domain : `wss://${domain}/production`;
}

const config = loadEnvFile(env);
if (apigwTag) {
  config.IMBUE_WS_URL = fetchVaultWsUrl(apigwTag);
  console.log(`Using Imbue WS URL from Vault (${apigwTag}): ${config.IMBUE_WS_URL}`);
}
const hasImbue = IMBUE_KEYS.every((k) => config[k] && config[k].length > 0);

// Build esbuild define map — replaces process.env.X with literal strings
const define = {
  'process.env.NODE_ENV': '"production"',
  'process.env.HAS_IMBUE_BACKEND': JSON.stringify(String(hasImbue)),
  // Baked into the bundles so src/shared/platforms.ts can filter PLATFORMS
  // to the platforms that ship on this build target (keeps the popup, the
  // pipeline, and storage keys in lockstep with the generated manifest).
  'process.env.BOUNCER_TARGET': JSON.stringify(target),
  'process.env.BOUNCER_NO_AD': JSON.stringify(String(noAd)),
};
for (const [key, value] of Object.entries(config)) {
  define[`process.env.${key}`] = JSON.stringify(value);
}

// When Imbue is not configured, swap auth.ts and ws-manager.ts with no-op
// stubs so the Firebase SDK and websocket code are excluded entirely.
const imbueStubPlugin = {
  name: 'imbue-stub',
  setup(b) {
    b.onResolve({ filter: /^\.\/auth$/ }, (args) => {
      if (args.importer.includes(path.join('src', 'background'))) {
        return { path: path.join(__dirname, 'src', 'background', 'auth.stub.ts') };
      }
    });
    b.onResolve({ filter: /^\.\/ws-manager$/ }, (args) => {
      if (args.importer.includes(path.join('src', 'background'))) {
        return { path: path.join(__dirname, 'src', 'background', 'ws-manager.stub.ts') };
      }
    });
  },
};
const imbuePlugins = hasImbue ? [] : [imbueStubPlugin];

const litertlmStub = { '@litert-lm/core': path.join(__dirname, 'litertlm-stub.js') };

const adapters = [
  { name: 'TwitterAdapter', path: path.join(__dirname, 'adapters/twitter/TwitterAdapter.ts') },
  { name: 'YouTubeAdapter', path: path.join(__dirname, 'adapters/youtube/YouTubeAdapter.ts') },
  { name: 'LinkedInAdapter', path: path.join(__dirname, 'adapters/linkedin/LinkedInAdapter.ts') },
  { name: 'FacebookAdapter', path: path.join(__dirname, 'adapters/facebook/FacebookAdapter.ts') },
].filter((a) => fs.existsSync(a.path));

// Copy LiteRT-LM's wasm loader + binary into dist/litertlm-wasm/ so the
// offscreen document can resolve them via chrome.runtime.getURL(...). By
// default the package resolves these from a jsdelivr CDN URL, which the
// extension CSP blocks — loadLiteRtLm() in the runtime points at this local
// directory instead.
//
// The package ships four variants (±relaxed-SIMD "compat", ±JSPI "asyncify",
// ~105 MB total) and its loader picks exactly one by feature detection, so
// each target only needs the variants its browser can ever select:
//   - chrome/firefox: store minimums guarantee relaxed-SIMD + JSPI
//     (minimum_chrome_version 137, strict_min_version 145), so only the
//     non-compat, non-asyncify pair is reachable (~21 MB vs ~105 MB).
//   - safari (macOS extension): JSPI is still behind a flag in Safari, so
//     the loader always falls back to the asyncify builds; relaxed-SIMD
//     detection varies by Safari version, so ship both asyncify variants.
//     (The iOS app strips dist/litertlm-wasm from its bundle entirely — it
//     uses the native LiteRT-LM frameworks, never wasm.)
const LITERTLM_WASM_BY_TARGET = {
  chrome: ['litertlm_wasm_internal'],
  firefox: ['litertlm_wasm_internal'],
  safari: ['litertlm_wasm_asyncify_internal', 'litertlm_wasm_compat_asyncify_internal'],
};

function copyLitertlmAssets() {
  const srcDir = path.join(__dirname, 'node_modules/@litert-lm/core/wasm');
  const dstDir = path.join(__dirname, 'dist/litertlm-wasm');
  // Always start clean so variants from older builds/targets don't linger in
  // dist/ (cut.js zips dist/ wholesale).
  fs.rmSync(dstDir, { recursive: true, force: true });
  if (!fs.existsSync(srcDir)) {
    console.warn('@litert-lm/core wasm dir not found — skipping copy');
    return;
  }
  const names = (LITERTLM_WASM_BY_TARGET[target] ?? LITERTLM_WASM_BY_TARGET.chrome)
    .flatMap((base) => [`${base}.js`, `${base}.wasm`]);
  fs.mkdirSync(dstDir, { recursive: true });
  for (const name of names) {
    const src = path.join(srcDir, name);
    if (!fs.existsSync(src)) {
      throw new Error(`Expected LiteRT-LM wasm asset missing: ${src}`);
    }
    fs.copyFileSync(src, path.join(dstDir, name));
  }
  console.log(`Copied LiteRT-LM wasm assets for ${target} (${names.join(', ')}) into dist/litertlm-wasm/`);
}

// Chrome Web Store policy (MV3 "remotely hosted code", violation "Blue
// Argon"): @litert-lm/core ships `LiteRtLm.DEFAULT_WASM_PATH =
// 'https://cdn.jsdelivr.net/...'`. Bouncer never uses it (loadLiteRtLm is
// always called with the packaged dist/litertlm-wasm/ URL), but the store's
// static scan flags the string in any bundle. Delete the declaration at
// bundle time so no CDN reference ships; LiteRtLm.DEFAULT_WASM_PATH is then
// undefined, so any call that forgets to pass a path fails loudly instead of
// fetching remote code.
const litertlmNoRemoteCodePlugin = {
  name: 'litertlm-no-remote-code',
  setup(b) {
    b.onLoad({ filter: /[\\/]@litert-lm[\\/]core[\\/].*\.js$/ }, async (args) => {
      const src = await fs.promises.readFile(args.path, 'utf8');
      // Drop the whole `static DEFAULT_WASM_PATH = 'https://cdn.jsdelivr...';`
      // declaration.
      const out = src.replace(
        /^[ \t]*static\s+DEFAULT_WASM_PATH\s*=\s*(['"`])https:\/\/cdn\.jsdelivr\.net\/[^'"`]*\1;?[ \t]*\r?\n/gm,
        '',
      );
      return { contents: out, loader: 'js' };
    });
  },
};

// Fail the build if any shipped script still references a script CDN, so a
// dependency bump can't silently reintroduce a Web Store violation.
const REMOTE_CODE_PATTERN = /https?:\/\/(cdn\.jsdelivr\.net|unpkg\.com|esm\.sh|cdnjs\.cloudflare\.com|cdn\.skypack\.dev)\//;
function assertNoRemoteCode() {
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (/\.(m?js|html)$/.test(entry.name)) {
        const m = fs.readFileSync(p, 'utf8').match(REMOTE_CODE_PATTERN);
        if (m) offenders.push(`${path.relative(__dirname, p)}: ${m[0]}`);
      }
    }
  };
  walk(path.join(__dirname, 'dist'));
  if (offenders.length) {
    throw new Error(`Remotely hosted code reference in build output (Chrome Web Store MV3 policy):\n  ${offenders.join('\n  ')}`);
  }
}

// hls.js for the See more inline video player (content/bluesky-see-more.ts),
// which imports it on the first video instead of bundling it into
// content.js. The light build: no subtitles, alternate audio or DRM.
// The module build is what browsers import(). The apps can't import from an
// extension URL, so they load the script build, which defines a global Hls.
function copyHlsAsset() {
  for (const file of ['hls.light.min.mjs', 'hls.light.min.js']) {
    fs.copyFileSync(
      path.join(__dirname, 'node_modules/hls.js/dist', file),
      path.join(__dirname, 'dist', file),
    );
  }
}

async function build() {
  const flavor = `env: ${env}${noAd ? ', no-ad' : ''}, target: ${target}`;
  console.log(hasImbue
    ? `Building with Imbue backend (${flavor})`
    : `Building without Imbue backend — auth & websocket stubbed (${flavor})`);

  // 0. Regenerate manifest.json from manifest.base.json + manifest.<target>.json.
  generateManifest(target);

  // Every file in dist/ is produced by this script, so start from empty —
  // outputs orphaned by renames/removed entry points would otherwise linger
  // and get swept into release zips and the app bundles.
  fs.rmSync(path.join(__dirname, 'dist'), { recursive: true, force: true });

  copyLitertlmAssets();
  copyHlsAsset();

  // 1. Background: bundles the LiteRT-LM SDK directly so the SW-side proxy can
  //    ship its message protocol without a second chunk. The actual Engine
  //    runtime only executes in the offscreen document (bundle 2), but
  //    importing the module from the SW is safe — nothing wasm-loads until
  //    you call Engine.create().
  const bgCtx = await esbuild.context({
    entryPoints: [path.join(__dirname, 'background.js')],
    outdir: path.join(__dirname, 'dist'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2020',
    minify: false,
    sourcemap: false,
    external: ['url'],
    define,
    plugins: [...imbuePlugins, litertlmNoRemoteCodePlugin],
  });

  // 2. Offscreen document bundle. Hosts LiteRT-LM's Engine; the SW opens
  //    this page on demand because the LiteRT-LM wasm loader uses script-tag
  //    injection (via @litertjs/wasm-utils), which is not available in MV3
  //    ESM service workers.
  const offscreenCtx = await esbuild.context({
    entryPoints: [path.join(__dirname, 'offscreen.js')],
    outdir: path.join(__dirname, 'dist'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2020',
    minify: false,
    sourcemap: false,
    external: ['url'],
    define,
    plugins: [litertlmNoRemoteCodePlugin],
  });

  // 3. Popup, content, onboarding & activate: fully self-contained (no external imports).
  const otherCtx = await esbuild.context({
    entryPoints: [
      path.join(__dirname, 'popup.js'),
      path.join(__dirname, 'content.js'),
      path.join(__dirname, 'onboarding.js'),
      path.join(__dirname, 'activate.js')
    ],
    bundle: true,
    outdir: path.join(__dirname, 'dist'),
    format: 'esm',
    platform: 'browser',
    target: 'es2020',
    minify: false,
    sourcemap: false,
    external: ['url'],
    define,
    plugins: imbuePlugins,
  });

  // 4. Sign-in bridge content script (injected on firebaseapp.com to relay credentials)
  const signinBridgeCtx = await esbuild.context({
    entryPoints: [path.join(__dirname, 'src/signin/bridge.ts')],
    outfile: path.join(__dirname, 'dist/signin-bridge.js'),
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    minify: false,
    sourcemap: false,
    define,
  });

  // 5. iOS app builds (IIFE, LiteRT-LM stubbed). Injected into a WKWebView
  // that has no WebGPU — iOS uses a native CoreML bridge instead, so stubbing
  // keeps these bundles small.
  const stubbedIifeEntries = {
    'background-app': 'background.js',
    'popup-app': 'popup.js',
  };
  const stubbedIifeCtxs = await Promise.all(
    Object.entries(stubbedIifeEntries).map(([name, src]) =>
      esbuild.context({
        entryPoints: { [name]: path.join(__dirname, src) },
        bundle: true,
        outdir: path.join(__dirname, 'dist'),
        format: 'iife',
        platform: 'browser',
        target: 'es2020',
        minify: false,
        sourcemap: false,
        external: ['url'],
        define,
        alias: { ...litertlmStub },
        plugins: imbuePlugins,
      })
    )
  );

  const contexts = [bgCtx, offscreenCtx, otherCtx, signinBridgeCtx, ...stubbedIifeCtxs];

  // Type-strip each platform adapter (unbundled, standalone content script).
  // Each adapter ships as its own dist/<Name>.js and is loaded by the manifest
  // entry for that site, so adding a new adapter is just a new entry here.
  for (const adapter of adapters) {
    const adapterCtx = await esbuild.context({
      entryPoints: [adapter.path],
      outfile: path.join(__dirname, `dist/${adapter.name}.js`),
      bundle: false,
      format: 'iife',
      platform: 'browser',
      target: 'es2020',
    });
    contexts.push(adapterCtx);
  }

  if (isWatch) {
    await Promise.all(contexts.map(c => c.watch()));
    console.log(`Watching for changes... (env: ${env})`);
  } else {
    await Promise.all(contexts.map(c => c.rebuild()));
    await Promise.all(contexts.map(c => c.dispose()));
    assertNoRemoteCode();

    const adapterOutputs = adapters.map((a) => `dist/${a.name}.js`).join(', ');
    console.log(`Build complete (env: ${env}): dist/background.js, dist/offscreen.js, dist/popup.js, dist/content.js, dist/background-app.js, dist/popup-app.js` +
      (adapterOutputs ? `, ${adapterOutputs}` : ''));
  }
}

build().catch((err) => {
  console.error('Build failed:', err);
  process.exit(1);
});
