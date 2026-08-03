#!/usr/bin/env node
/**
 * @module ai/scripts/lifecycle/auto-update/autoUpdateRunner
 * @summary The unattended caller: brings a deployed plane to the current channel head by invoking the
 * shipped deploy pipeline, and proves the plane actually moved.
 *
 * ## Why this exists
 *
 * `ai/examples/cloud-deployment/deploy-pipeline.sh` has been able to do this safely for a long time —
 * it resolves one pin, runs the survivability preflight, recreates containers, health-gates on
 * `--wait`, never runs `down -v`, and pins the project name so volumes reattach. `git grep
 * deploy-pipeline` returns its own README, its contract guide, a Windows note and archived issues.
 * **Nothing has ever called it.** Correct, unwired code updates nothing, and the planes drifted
 * hundreds of commits behind while every part of the mechanism worked.
 *
 * This is the missing caller and deliberately nothing more. It re-implements no preflight, no project
 * pinning, no health gating — it discovers identity, decides, delegates, and verifies.
 *
 * ## The authority boundary it respects
 *
 * The deployment authority must sit **outside the set it updates**: a process inside the cohort cannot
 * reliably replace the image it is running from. So this runs on the host, from a host checkout, under
 * a scheduler that is not part of the plane — and it never uses the orchestrator's container runtime
 * bridge, whose lifecycle allowlist is frozen to `restart` for exactly this reason.
 *
 * ## Enablement is an input, never a lookup
 *
 * `--enabled <value>` (or `NEO_AUTO_UPDATE_ENABLED`) is supplied by the invoker and the run **refuses
 * when it is absent**. Resolving it from the config tree would put the off switch inside the thing
 * being replaced — unreachable in precisely the failure where it matters.
 *
 * ## Usage
 *
 * ```bash
 * node ai/scripts/lifecycle/auto-update/autoUpdateRunner.mjs --enabled true --dry-run
 * NEO_AUTO_UPDATE_ENABLED=true node ai/scripts/lifecycle/auto-update/autoUpdateRunner.mjs
 * ```
 *
 * Install it on a schedule with `com.neomjs.auto-update.plist`; see this directory's README.
 */
import {execFile}      from 'node:child_process';
import path            from 'node:path';
import process         from 'node:process';
import {promisify}     from 'node:util';
import {fileURLToPath} from 'node:url';

import {
    buildPipelineEnv,
    evaluateEnablement,
    evaluateOutcome,
    evaluateRevisionDrift,
    formatReceipt,
    UPDATE_VERDICT
} from './autoUpdateCore.mjs';

const execFileAsync = promisify(execFile),
      __filename    = fileURLToPath(import.meta.url),
      __dirname     = path.dirname(__filename),
      REPO_ROOT     = path.resolve(__dirname, '../../../..'),
      PIPELINE_REL  = 'ai/examples/cloud-deployment/deploy-pipeline.sh',
      REVISION_FILE = '/app/.neo-revision',
      DEFAULT_REPO  = 'https://github.com/neomjs/neo.git',
      DEFAULT_SERVICES = ['orchestrator', 'kb-server', 'mc-server'];

/**
 * @summary Parses argv.
 * @param {String[]} argv
 * @returns {Object}
 */
export function parseArgs(argv = []) {
    const options = {
        channel : 'dev',
        dryRun  : false,
        enabled : process.env.NEO_AUTO_UPDATE_ENABLED ?? null,
        repoUrl : DEFAULT_REPO,
        services: DEFAULT_SERVICES
    };

    for (let index = 0; index < argv.length; index++) {
        const [flag, inline] = argv[index].split('='),
              value          = inline ?? argv[index + 1];

        switch (flag) {
            case '--enabled' : options.enabled  = value; if (!inline) index++; break;
            case '--channel' : options.channel  = value; if (!inline) index++; break;
            case '--repo-url': options.repoUrl  = value; if (!inline) index++; break;
            case '--services': options.services = value.split(',').map(s => s.trim()).filter(Boolean); if (!inline) index++; break;
            case '--dry-run' : options.dryRun   = true; break;
        }
    }

    return options
}

/**
 * @summary Discovers the plane's Compose identity from the running containers' own labels.
 *
 * Never defaults and never hardcodes. `deploy-pipeline.sh` defaults to project `neo-agent-os` and a
 * single compose file; a real plane is frequently neither, and the deploy home may be a different
 * checkout than the one this script runs from. Guessing produces a parallel stack on fresh volumes
 * that looks like a broken pipeline when the pipeline is fine.
 *
 * @param {Object} [options]
 * @returns {Promise<Object>} `{project, configFiles, workingDir}`
 * @throws {Error} When no container carries the labels — an undiscoverable plane is never assumed.
 */
export async function discoverComposeIdentity({service = DEFAULT_SERVICES[0], execFileFn = execFileAsync} = {}) {
    const {stdout: names} = await execFileFn('docker', [
        'ps', '--filter', `label=com.docker.compose.service=${service}`, '--format', '{{.Names}}'
    ]);

    const container = names.split('\n').map(line => line.trim()).filter(Boolean)[0];

    if (!container) {
        throw new Error(`No running container carries label com.docker.compose.service=${service}. ` +
                        'Refusing to guess a Compose identity.')
    }

    const {stdout: raw} = await execFileFn('docker', ['inspect', container, '--format', '{{json .Config.Labels}}']),
          labels        = JSON.parse(raw),
          configFiles   = (labels['com.docker.compose.project.config_files'] || '')
              .split(',').map(entry => entry.trim()).filter(Boolean);

    if (!labels['com.docker.compose.project'] || configFiles.length === 0) {
        throw new Error(`Container ${container} carries no usable Compose project labels.`)
    }

    return {
        configFiles,
        project   : labels['com.docker.compose.project'],
        workingDir: labels['com.docker.compose.project.working_dir'] || null
    }
}

/**
 * @summary Resolves a mutable channel to an immutable revision, once, before anything is built.
 *
 * Docker does not invalidate a clone layer when a branch moves, so building against a channel name
 * cannot prove the source was re-fetched. Resolving here means the pin is a build input and the image
 * can honestly state what it contains.
 *
 * @returns {Promise<String>} Full 40-character SHA.
 */
export async function resolveChannelHead({channel = 'dev', repoUrl = DEFAULT_REPO, execFileFn = execFileAsync} = {}) {
    const {stdout} = await execFileFn('git', ['ls-remote', repoUrl, channel]),
          sha      = stdout.split('\t')[0]?.trim();

    if (!/^[0-9a-f]{40}$/i.test(sha || '')) {
        throw new Error(`Could not resolve ${channel} on ${repoUrl} to a 40-character SHA (got ${JSON.stringify(sha)}).`)
    }

    return sha
}

/**
 * @summary Reads each service's measured revision from inside its container.
 *
 * `/app/.neo-revision` is written at build time and is the primary provenance fact — the image labels
 * are its machine-readable echo and can be absent. A service whose file cannot be read is reported as
 * `null`, which the core treats as unknown rather than current.
 *
 * @returns {Promise<Object<String,String|null>>}
 */
export async function readDeployedRevisions({composeIdentity, services = DEFAULT_SERVICES, execFileFn = execFileAsync} = {}) {
    const composeArgs = composeIdentity.configFiles.flatMap(file => ['-f', file])
              .concat(['--project-name', composeIdentity.project]),
          revisions   = {};

    for (const service of services) {
        try {
            const {stdout} = await execFileFn('docker', ['compose', ...composeArgs, 'exec', '-T', service, 'cat', REVISION_FILE]);
            const value = stdout.trim();

            revisions[service] = /^[0-9a-f]{7,40}$/i.test(value) ? value : null
        } catch {
            revisions[service] = null
        }
    }

    return revisions
}

/**
 * @summary Runs one unattended update cycle.
 * @returns {Promise<Object>} `{verdict, exitCode, receipt}`
 */
export async function runAutoUpdate({argv = [], logger = console, execFileFn = execFileAsync} = {}) {
    const options    = parseArgs(argv),
          enablement = evaluateEnablement(options.enabled);

    if (!enablement.permitted) {
        const receipt = formatReceipt({reason: enablement.reason, verdict: enablement.verdict});

        logger.error(receipt);

        // An absent input is a misconfiguration and must fail loudly; a deliberate off switch is a
        // clean no-op, or every disabled plane would page someone every night.
        return {exitCode: enablement.verdict === UPDATE_VERDICT.noEnablement ? 2 : 0, receipt, verdict: enablement.verdict}
    }

    const composeIdentity = await discoverComposeIdentity({execFileFn}),
          targetRevision  = await resolveChannelHead({channel: options.channel, execFileFn, repoUrl: options.repoUrl}),
          before          = await readDeployedRevisions({composeIdentity, execFileFn, services: options.services}),
          drift           = evaluateRevisionDrift({deployedRevisions: before, targetRevision});

    if (!drift.needsUpdate) {
        const receipt = formatReceipt({
            from   : drift.distinctRevisions.join(','),
            project: composeIdentity.project,
            reason : drift.reason,
            to     : targetRevision,
            verdict: drift.verdict
        });

        logger.log(receipt);

        // A diverged or unreadable cohort is a finding, not a quiet skip.
        const isFinding = drift.verdict === UPDATE_VERDICT.cohortSplit || drift.verdict === UPDATE_VERDICT.driftUnknown;

        return {exitCode: isFinding ? 1 : 0, receipt, verdict: drift.verdict}
    }

    if (options.dryRun) {
        const receipt = formatReceipt({
            from   : drift.distinctRevisions.join(','),
            project: composeIdentity.project,
            reason : 'dry-run: the pipeline was NOT invoked',
            to     : targetRevision,
            verdict: drift.verdict
        });

        logger.log(receipt);

        return {exitCode: 0, receipt, verdict: drift.verdict}
    }

    const pipelineEnv = buildPipelineEnv({composeIdentity, targetRevision, delimiter: path.delimiter});

    let pipelineExitCode = 0;

    try {
        await execFileFn(path.join(REPO_ROOT, PIPELINE_REL), [], {
            cwd: composeIdentity.workingDir || REPO_ROOT,
            env: {...process.env, ...pipelineEnv}
        })
    } catch (error) {
        pipelineExitCode = typeof error?.code === 'number' ? error.code : 1;
        logger.error(`[auto-update] pipeline failed: ${error?.message || error}`)
    }

    const after   = await readDeployedRevisions({composeIdentity, execFileFn, services: options.services}),
          outcome = evaluateOutcome({deployedRevisions: after, pipelineExitCode, targetRevision}),
          receipt = formatReceipt({
              from    : drift.distinctRevisions.join(','),
              project : composeIdentity.project,
              reason  : outcome.reason,
              services: options.services,
              to      : targetRevision,
              verdict : outcome.verdict
          });

    outcome.landed ? logger.log(receipt) : logger.error(receipt);

    return {exitCode: outcome.landed ? 0 : 1, receipt, verdict: outcome.verdict}
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
    runAutoUpdate({argv: process.argv.slice(2)})
        .then(result => {process.exitCode = result.exitCode})
        .catch(error => {
            console.error(`[auto-update] ${error?.stack || error}`);
            process.exitCode = 2
        })
}
