// CI validation gate for built extension manifests.
// Validates the "background" section of a manifest produced by scripts/build.ps1
// for a given target browser ("chrome" | "firefox").
//
// build.ps1 transform (read-only reference, not modified here):
//   chrome : removes background.scripts, keeps background.service_worker
//            -> background: { service_worker: "background.js" }
//   firefox: removes background.service_worker, keeps/creates background.scripts
//            -> background: { scripts: ["shared.js", "background.js"] }
//
// Usage:
//   node scripts/validate-built-manifest.mjs <manifest.json> <chrome|firefox>
//   node scripts/validate-built-manifest.mjs --self-test
//
// Exits 0 when the manifest is valid for the target browser, 1 otherwise.

const REQUIRED_TOP_LEVEL = ["manifest_version", "name", "version"];

function fail(errors, message) {
  errors.push(message);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function isNonEmptyStringArray(value) {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(function (item) { return isNonEmptyString(item); })
  );
}

function validate(manifest, browser) {
  var errors = [];

  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    errors.push("manifest is not a JSON object");
    return errors;
  }

  for (var i = 0; i < REQUIRED_TOP_LEVEL.length; i++) {
    var key = REQUIRED_TOP_LEVEL[i];
    if (!(key in manifest)) {
      fail(errors, "missing required top-level key: " + key);
    }
  }

  if (manifest.manifest_version !== 3) {
    fail(errors, "manifest_version must be 3, got: " + JSON.stringify(manifest.manifest_version));
  }

  if (!manifest.background || typeof manifest.background !== "object" || Array.isArray(manifest.background)) {
    fail(errors, "background must be an object");
    return errors;
  }

  var service_worker = manifest.background.service_worker;
  var scripts = manifest.background.scripts;

  if (browser === "chrome") {
    if (!isNonEmptyString(service_worker)) {
      fail(errors, "chrome: background.service_worker must be a non-empty string");
    }
    if (Array.isArray(scripts) && scripts.length > 0) {
      fail(errors, "chrome: background.scripts must be absent or empty, got: " + JSON.stringify(scripts));
    }
  } else {
    // firefox: build.ps1 produces background.scripts as a non-empty array
    // (["shared.js", <service_worker value>]) and removes service_worker.
    // Accept either a non-empty scripts array or a service_worker string.
    var hasScripts = isNonEmptyStringArray(scripts);
    var hasServiceWorker = isNonEmptyString(service_worker);
    if (!hasScripts && !hasServiceWorker) {
      fail(errors, "firefox: background.scripts must be a non-empty array (or background.service_worker present)");
    }
    if (hasScripts && hasServiceWorker) {
      fail(errors, "firefox: background.scripts and background.service_worker are mutually exclusive");
    }
  }

  return errors;
}

async function readManifest(path) {
  var fs = await import("fs");
  var text = fs.readFileSync(path, "utf8");
  return JSON.parse(text);
}

function runSelfTest() {
  var cases = [
    { name: "chrome rejects manifest that wrongly keeps background.scripts", browser: "chrome", manifest: { manifest_version: 3, name: "test", version: "1.0", background: { service_worker: "background.js", scripts: ["shared.js", "background.js"] } }, expectValid: false },
    { name: "firefox rejects manifest missing background entirely", browser: "firefox", manifest: { manifest_version: 3, name: "test", version: "1.0" }, expectValid: false },
    { name: "chrome accepts service_worker-only background", browser: "chrome", manifest: { manifest_version: 3, name: "test", version: "1.0", background: { service_worker: "background.js" } }, expectValid: true },
    { name: "chrome accepts empty background.scripts array", browser: "chrome", manifest: { manifest_version: 3, name: "test", version: "1.0", background: { service_worker: "background.js", scripts: [] } }, expectValid: true },
    { name: "firefox accepts non-empty background.scripts", browser: "firefox", manifest: { manifest_version: 3, name: "test", version: "1.0", background: { scripts: ["shared.js", "background.js"] } }, expectValid: true },
    { name: "firefox rejects empty background.scripts array", browser: "firefox", manifest: { manifest_version: 3, name: "test", version: "1.0", background: { scripts: [] } }, expectValid: false },
    { name: "rejects manifest_version 2", browser: "chrome", manifest: { manifest_version: 2, name: "test", version: "1.0", background: { scripts: ["background.js"] } }, expectValid: false },
  ];

  var failures = 0;
  for (var i = 0; i < cases.length; i++) {
    var c = cases[i];
    var errors = validate(c.manifest, c.browser);
    var valid = errors.length === 0;
    var ok = valid === c.expectValid;
    if (!ok) {
      failures += 1;
      console.error("SELF-TEST FAIL: " + c.name + " -> expected " + (c.expectValid ? "valid" : "invalid") + ", got " + (valid ? "valid" : "invalid") + (errors.length ? ": " + errors.join("; ") : ""));
    } else {
      console.log("SELF-TEST PASS: " + c.name);
    }
  }

  if (failures > 0) {
    console.error("SELF-TEST: " + failures + " case(s) failed");
    process.exit(1);
  }
  console.log("SELF-TEST: all " + cases.length + " cases passed");
  process.exit(0);
}

async function main() {
  var args = process.argv.slice(2);

  if (args.indexOf("--self-test") !== -1) {
    runSelfTest();
    return;
  }

  if (args.length !== 2) {
    console.error("Usage: node scripts/validate-built-manifest.mjs <manifest.json> <chrome|firefox>");
    console.error("       node scripts/validate-built-manifest.mjs --self-test");
    process.exit(1);
  }

  var manifestPath = args[0];
  var browser = args[1];
  if (browser !== "chrome" && browser !== "firefox") {
    console.error("invalid browser target: " + browser + " (expected chrome|firefox)");
    process.exit(1);
  }

  var manifest;
  try {
    manifest = await readManifest(manifestPath);
  } catch (err) {
    console.error("cannot read/parse " + manifestPath + ": " + err.message);
    process.exit(1);
  }

  var errors = validate(manifest, browser);
  if (errors.length > 0) {
    console.error("INVALID " + browser + " manifest: " + manifestPath);
    for (var j = 0; j < errors.length; j++) {
      console.error("  - " + errors[j]);
    }
    process.exit(1);
  }

  console.log("VALID " + browser + " manifest: " + manifestPath);
  process.exit(0);
}

main().catch(function (err) {
  console.error("unexpected error: " + err.message);
  process.exit(1);
});

