#!/usr/bin/env node
// Steps of .github/workflows/release.yml: order, same-spec check, promote, record.
// Inputs arrive only through the environment. Every line printed here is built from
// versions, tags and commits, never from the environment's values, and goes through
// scrub() as well so a credential cannot reach a log or the run summary (R17).

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertRegistryConfig,
  defaultExec,
  output,
  readJson,
  reasonFile,
  runCommand,
  scrub,
  sha256,
  token,
  visibility,
  writeFailureSummary
} from './build.mjs';
import {
  PACKAGE_NAME,
  REGISTRY,
  ReleaseCheckError,
  TARGET_TAG,
  checkDistIdentical,
  checkOrder,
  checkVersionAbsent,
  checkVisibility,
  formatState,
  isTagKindValid,
  minorOfBuild,
  nextReleaseVersion,
  parseReleaseInputs,
  parseState,
  plainReleases,
  promotedMetadata,
  specHash12
} from './checks.mjs';
import { fetchPackument, packPublished, readPublishedMetadata } from './registry.mjs';

const STATE_FIXTURES = 'test/fixtures/state';
// Dry runs may find a source build here instead of the registry: <version>.tgz (D46).
const SOURCE_FIXTURES = 'test/fixtures/release';
const REASON_FILE = 'release-failure-reason.txt';
const PUSH_ATTEMPTS = 5;
const BOT = ['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com'];

const fail = (message) => {
  throw new ReleaseCheckError(message);
};

function report(ctx, line) {
  const text = scrub(line, ctx.env);
  console.log(text);
  if (ctx.env.GITHUB_STEP_SUMMARY) appendFileSync(ctx.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

const stateFile = (ctx, inputs) =>
  join(inputs.dryRun ? STATE_FIXTURES : join(ctx.env.SPECS_DIR ?? 'specs-branch', 'state'), `${inputs.environment}.sha`);

const readState = (path) => parseState(existsSync(path) ? readFileSync(path, 'utf8') : null);

function moveTag(ctx, inputs, version, tag) {
  if (inputs.dryRun) {
    report(ctx, `Dry run: would move dist-tag ${tag} to ${version}.`);
    return;
  }
  try {
    ctx.exec('npm', ['dist-tag', 'add', `${PACKAGE_NAME}@${version}`, tag, '--registry', REGISTRY], {
      env: ctx.env
    });
  } catch {
    fail(`moving dist-tag ${tag} to ${version} failed`);
  }
  report(ctx, `Moved dist-tag ${tag} to ${version}.`);
}

// dist/ file path -> SHA-256 of its bytes. A link or other non-file entry cannot be
// compared byte for byte, so it counts as a difference.
function hashDist(root) {
  const dist = join(root, 'dist');
  const hashes = {};
  if (!existsSync(dist)) return hashes;
  for (const entry of readdirSync(dist, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    const relative = path.slice(dist.length + 1);
    if (entry.isDirectory()) continue;
    hashes[relative] = entry.isFile() ? sha256(readFileSync(path)) : `non-file entry (${entry.name})`;
  }
  return hashes;
}

function extract(ctx, tarball, label) {
  const dir = mkdtempSync(join(tmpdir(), `sdk-${label}-`));
  ctx.exec('tar', ['-xzf', resolve(tarball), '-C', dir], { cwd: dir });
  return join(dir, 'package');
}

function sourceTarball(ctx, inputs, version, published) {
  const fixture = join(SOURCE_FIXTURES, `${version}.tgz`);
  if (inputs.dryRun && existsSync(fixture)) return fixture;
  if (published) return packPublished({ exec: ctx.exec, version });
  if (inputs.dryRun) return null;
  return fail(`build ${version} is not in the registry`);
}

// A plain version already made from this build, left by a run that failed before the
// tag moved; reusing it keeps a retry from publishing a second copy.
function findPromotion(ctx, inputs, versions, minor, buildVersion) {
  return plainReleases(versions, minor).find((version) => {
    const meta = readPublishedMetadata({ exec: ctx.exec, version });
    return meta.sourceBuild === buildVersion && meta.specSha256 === inputs.specSha256;
  });
}

async function promoteSandbox(ctx, inputs, buildVersion, published) {
  if (published) {
    const meta = readPublishedMetadata({ exec: ctx.exec, version: buildVersion });
    if (meta.specSha256 !== inputs.specSha256) fail(`build ${buildVersion} was not made from the release's spec`);
  }
  checkVisibility(await visibility(ctx, inputs), { allowMissing: false });
  moveTag(ctx, inputs, buildVersion, 'sandbox');
  report(ctx, `${inputs.dryRun ? 'Dry run: would leave' : 'Sandbox release:'} sandbox pointing at ${buildVersion}; no version was created.`);
}

async function promoteProduction(ctx, inputs, buildVersion, minor, versions, published) {
  let plain = findPromotion(ctx, inputs, versions, minor, buildVersion);
  const tarball = plain ? null : sourceTarball(ctx, inputs, buildVersion, published);
  if (!plain && tarball === null) {
    report(
      ctx,
      `Dry run: build ${buildVersion} is not in the registry, so there is nothing to repack; ` +
        `would publish ${nextReleaseVersion(versions, minor)} with --tag promoting and move latest to it.`
    );
    return;
  }

  if (plain) {
    report(ctx, `Version ${plain} is already promoted from ${buildVersion}; publishing nothing.`);
  } else {
    plain = nextReleaseVersion(versions, minor);
    checkVersionAbsent(plain, versions);
    const packageDir = extract(ctx, tarball, 'source');
    const manifest = readJson(join(packageDir, 'package.json'));
    if (manifest.version !== buildVersion) fail(`the source tarball holds ${manifest.version}, not ${buildVersion}`);
    if (manifest.palisade?.specSha256 !== inputs.specSha256) {
      fail(`build ${buildVersion} was not made from the release's spec`);
    }
    // The manifest that will be published, not only the repository's own.
    assertRegistryConfig(ctx, manifest);
    const before = hashDist(packageDir);

    const releaseRun = `${ctx.env.GITHUB_SERVER_URL}/${ctx.env.GITHUB_REPOSITORY}/actions/runs/${ctx.env.GITHUB_RUN_ID}`;
    writeFileSync(
      join(packageDir, 'package.json'),
      `${JSON.stringify(
        {
          ...manifest,
          version: plain,
          palisade: promotedMetadata({ inputs, source: manifest.palisade, sourceBuild: buildVersion, releaseRun })
        },
        null,
        2
      )}\n`
    );

    // Scripts stay off: nothing may regenerate or rewrite dist/ between the build and
    // the publish.
    const packDir = mkdtempSync(join(tmpdir(), 'sdk-repack-'));
    ctx.exec('npm', ['pack', '--ignore-scripts', '--pack-destination', packDir], { cwd: packageDir, env: ctx.env });
    const [repacked] = readdirSync(packDir).filter((name) => name.endsWith('.tgz'));
    if (!repacked) fail('npm pack produced no tarball for the promoted version');
    const after = hashDist(extract(ctx, join(packDir, repacked), 'repack'));
    checkDistIdentical(before, after);
    report(ctx, `dist/ of ${plain} is byte-identical to ${buildVersion} (${Object.keys(before).length} files).`);

    // The verified tarball is the one published. `promoting` is never `latest`: without a
    // tag npm would move `latest` before the checks below (D36).
    const args = ['publish', join(packDir, repacked), '--tag', 'promoting', '--registry', REGISTRY];
    if (inputs.dryRun) args.push('--dry-run');
    try {
      ctx.exec('npm', args, { env: ctx.env });
    } catch {
      fail(`publishing ${plain} failed`);
    }
    report(ctx, `${inputs.dryRun ? 'Dry run: would publish' : 'Published'} ${plain}.`);
  }

  checkVisibility(await visibility(ctx, inputs), { allowMissing: false });
  moveTag(ctx, inputs, plain, 'latest');
  if (!inputs.dryRun) {
    // Housekeeping only: a leftover `promoting` tag does no harm.
    try {
      ctx.exec('npm', ['dist-tag', 'rm', PACKAGE_NAME, 'promoting', '--registry', REGISTRY], { env: ctx.env });
    } catch {
      report(ctx, 'Could not remove the promoting dist-tag; it is harmless and can be removed by hand.');
    }
  }
  report(ctx, `${inputs.dryRun ? 'Dry run: would leave' : 'Production release:'} latest pointing at ${plain}, promoted from ${buildVersion}.`);
}

export const commands = {
  // Ordering and the same-spec check. Everything after it reads its outputs only.
  async gate(ctx) {
    const inputs = parseReleaseInputs(ctx.env);
    for (const [name, value] of Object.entries({
      environment: inputs.environment,
      specSha256: inputs.specSha256,
      apiGatewaySha: inputs.apiGatewaySha,
      protoSha: inputs.protoSha,
      mergeSha: inputs.mergeSha,
      sourceRun: inputs.sourceRun
    })) {
      output(ctx.env, name, value);
    }

    const order = checkOrder(readState(stateFile(ctx, inputs)), inputs);
    if (!order.proceed) {
      output(ctx.env, 'action', 'stop');
      report(ctx, `Nothing changed: ${order.reason}.`);
      return;
    }

    const packument = await fetchPackument({ fetch: ctx.fetch, token: token(ctx.env) });
    const tagName = TARGET_TAG[inputs.environment];
    const tagVersion = packument?.distTags[tagName];
    if (tagVersion && isTagKindValid(inputs.environment, tagVersion)) {
      const meta = readPublishedMetadata({ exec: ctx.exec, version: tagVersion });
      if (meta.specSha256 === inputs.specSha256) {
        output(ctx.env, 'action', 'noop');
        report(ctx, `${tagName} already points at ${tagVersion}, built from spec ${specHash12(inputs.specSha256)}; nothing to release.`);
        return;
      }
    }
    output(ctx.env, 'action', 'promote');
    report(ctx, `Spec ${specHash12(inputs.specSha256)} is new for ${inputs.environment}; promoting.`);
  },

  async promote(ctx) {
    const inputs = parseReleaseInputs(ctx.env);
    const buildVersion = ctx.env.BUILD_VERSION ?? '';
    const minor = minorOfBuild(buildVersion, specHash12(inputs.specSha256));
    const packument = await fetchPackument({ fetch: ctx.fetch, token: token(ctx.env) });
    const versions = packument?.versions ?? [];
    const published = versions.includes(buildVersion);
    if (!published && !inputs.dryRun) fail(`build ${buildVersion} is not in the registry`);

    if (inputs.environment === 'sandbox') await promoteSandbox(ctx, inputs, buildVersion, published);
    else await promoteProduction(ctx, inputs, buildVersion, minor, versions, published);
  },

  // Written after a promotion or a no-op, so a later release of an older commit stops
  // even when no tag moved. The push is retried: custody and other environments write to
  // the same branch.
  async record(ctx) {
    const inputs = parseReleaseInputs(ctx.env);
    const dir = ctx.env.SPECS_DIR ?? 'specs-branch';
    if (inputs.dryRun) {
      report(ctx, `Dry run: would record ${inputs.mergeSha} ${inputs.mergeSeq} in state/${inputs.environment}.sha.`);
      return;
    }
    const file = stateFile(ctx, inputs);
    const git = (...args) => ctx.exec('git', args, { cwd: dir, env: ctx.env });
    const sleep = ctx.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

    for (let attempt = 1; attempt <= PUSH_ATTEMPTS; attempt += 1) {
      if (attempt > 1) {
        // Drops the commit the rejected push left behind and starts from the remote tip.
        try {
          git('fetch', 'origin', 'specs');
          git('reset', '--hard', 'origin/specs');
        } catch {
          if (attempt < PUSH_ATTEMPTS) await sleep(attempt * 2000);
          continue;
        }
      }
      const recorded = readState(file);
      const order = checkOrder(recorded, inputs);
      if (!order.proceed) {
        report(ctx, `State left as it is: ${order.reason}.`);
        return;
      }
      if (recorded?.mergeSha === inputs.mergeSha && recorded.mergeSeq === inputs.mergeSeq) return;
      mkdirSync(join(dir, 'state'), { recursive: true });
      writeFileSync(file, formatState(inputs));
      try {
        git('add', `state/${inputs.environment}.sha`);
        git(...BOT, 'commit', '-m', `state: ${inputs.environment} ${inputs.mergeSha.slice(0, 12)} (${inputs.mergeSeq})`);
        git('push', 'origin', 'HEAD:refs/heads/specs');
        report(ctx, `Recorded ${inputs.mergeSha} ${inputs.mergeSeq} for ${inputs.environment}.`);
        return;
      } catch {
        if (attempt < PUSH_ATTEMPTS) await sleep(attempt * 2000);
      }
    }
    fail(`could not record the release state for ${inputs.environment} after ${PUSH_ATTEMPTS} attempts`);
  },

  async summary(ctx) {
    writeFailureSummary(ctx.env, { title: 'SDK release failed', reasonPath: reasonFile(ctx.env, REASON_FILE) });
  }
};

export const run = (name, ctx) => runCommand(commands, name, ctx, REASON_FILE);

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await run(process.argv[2], { env: process.env, fetch: globalThis.fetch, exec: defaultExec });
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
