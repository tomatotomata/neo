/**
 * @module ai/scripts/lifecycle/auto-update/autoUpdateCore
 * @summary Pure decision core for the unattended update caller: is an update warranted, is it
 * permitted, and did it land.
 *
 * Every function here is total and side-effect free — the driver owns Docker and git, this owns the
 * verdicts. That split exists because the interesting failures are decisions ("we updated when we
 * should not have", "we reported success on a stack that never moved"), and a decision that can only
 * be tested by mutating a live plane is a decision nobody tests.
 *
 * ## What this deliberately does NOT decide
 *
 * **Enablement.** The caller is told whether it may run; it never resolves that itself. A boot-resolved
 * config tree cannot disable an updater that replaces the image containing it, so the authority has to
 * sit with whatever invokes the caller — launchd, cron, CI. `evaluateEnablement` therefore refuses on
 * absence rather than defaulting either way: an updater that assumes "yes" is an updater nobody can
 * turn off, and one that assumes "no" is one nobody notices is dead.
 *
 * **Cadence.** No interval policy lives here. `dev` receives routine `chore(data)` commits, so an
 * interval keyed to branch movement would rebuild the plane against churn rather than against a
 * meaningful change. The schedule belongs to the invoking agent, and admissibility — *which* cohorts a
 * target may take at all — is a separate contract this caller consumes rather than defines.
 */

/**
 * Terminal verdicts. A run ends in exactly one of these, and each names what happened rather than
 * whether it was convenient.
 */
export const UPDATE_VERDICT = Object.freeze({
    disabled     : 'disabled',
    noEnablement : 'no-enablement-input',
    alreadyOnPin : 'already-on-target',
    driftUnknown : 'revision-unknown',
    cohortSplit  : 'cohort-revisions-diverged',
    updatePlanned: 'update-planned',
    updateLanded : 'update-landed',
    updateFailed : 'update-failed',
    didNotMove   : 'pipeline-succeeded-but-revision-did-not-move'
});

/**
 * @summary Decides whether the caller is permitted to run at all.
 *
 * Tri-state on purpose. `undefined`/`null` is not "off" — it means nobody told us, which is a
 * misconfiguration and must be loud. Only an explicit falsey value is a deliberate off switch.
 *
 * @param {String|Boolean|null} [input] Enablement as supplied by the invoker.
 * @returns {Object} `{permitted, verdict, reason}`
 */
export function evaluateEnablement(input) {
    if (input === undefined || input === null || String(input).trim() === '') {
        return {
            permitted: false,
            verdict  : UPDATE_VERDICT.noEnablement,
            reason   : 'No enablement input. The invoker (launchd/cron/CI) must state it explicitly; ' +
                       'this caller does not resolve it from config, because a config tree cannot ' +
                       'disable the updater that replaces the image containing it.'
        }
    }

    const normalized = String(input).trim().toLowerCase(),
          permitted  = normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on';

    return permitted
        ? {permitted: true, verdict: null, reason: null}
        : {permitted: false, verdict: UPDATE_VERDICT.disabled, reason: `Enablement input is ${JSON.stringify(input)}.`}
}

/**
 * @summary Decides whether the running cohort needs the target revision.
 *
 * Reads every service, not one. A cohort whose members disagree is its own finding: it means a prior
 * transition landed partially, and updating from that state would bury the evidence under a new
 * rollout. The caller stops instead — a human reads a diverged cohort faster than a receipt does.
 *
 * @param {Object} options
 * @param {Object<String,String|null>} options.deployedRevisions Service name → revision, `null` when unreadable.
 * @param {String} options.targetRevision Full 40-char SHA the plane should reach.
 * @returns {Object} `{needsUpdate, verdict, reason, distinctRevisions}`
 */
export function evaluateRevisionDrift({deployedRevisions = {}, targetRevision} = {}) {
    const services = Object.keys(deployedRevisions);

    if (!targetRevision || !/^[0-9a-f]{40}$/i.test(targetRevision)) {
        return {
            needsUpdate      : false,
            verdict          : UPDATE_VERDICT.driftUnknown,
            reason           : `Target revision is not a resolved 40-character SHA: ${JSON.stringify(targetRevision)}. ` +
                               'A mutable channel name is policy input, never a build identity.',
            distinctRevisions: []
        }
    }

    if (services.length === 0) {
        return {
            needsUpdate      : false,
            verdict          : UPDATE_VERDICT.driftUnknown,
            reason           : 'No services were read. An empty cohort is unknown state, never "up to date".',
            distinctRevisions: []
        }
    }

    const unreadable = services.filter(service => !deployedRevisions[service]);

    if (unreadable.length > 0) {
        return {
            needsUpdate      : false,
            verdict          : UPDATE_VERDICT.driftUnknown,
            reason           : `Could not read a revision for: ${unreadable.join(', ')}. An image predating the ` +
                               'provenance contract is unknown-revision, and unknown is never treated as current.',
            distinctRevisions: []
        }
    }

    const distinctRevisions = [...new Set(services.map(service => deployedRevisions[service]))];

    if (distinctRevisions.length > 1) {
        return {
            needsUpdate: false,
            verdict    : UPDATE_VERDICT.cohortSplit,
            reason     : `Cohort revisions diverge (${distinctRevisions.join(', ')}). A partial prior transition is ` +
                         'a finding; rolling forward over it would erase the evidence.',
            distinctRevisions
        }
    }

    return distinctRevisions[0].toLowerCase() === targetRevision.toLowerCase()
        ? {needsUpdate: false, verdict: UPDATE_VERDICT.alreadyOnPin, reason: null, distinctRevisions}
        : {needsUpdate: true,  verdict: UPDATE_VERDICT.updatePlanned, reason: null, distinctRevisions}
}

/**
 * @summary Decides whether an update actually landed.
 *
 * A zero exit from the pipeline is not arrival. The pipeline's own health gate proves services are
 * healthy, which is a different claim from "these services are running the revision we asked for" —
 * a stack that never rebuilt is perfectly healthy. Only the revision file settles it.
 *
 * @param {Object} options
 * @param {Number} options.pipelineExitCode
 * @param {Object<String,String|null>} options.deployedRevisions Revisions read AFTER the run.
 * @param {String} options.targetRevision
 * @returns {Object} `{landed, verdict, reason}`
 */
export function evaluateOutcome({pipelineExitCode, deployedRevisions = {}, targetRevision} = {}) {
    if (pipelineExitCode !== 0) {
        return {
            landed : false,
            verdict: UPDATE_VERDICT.updateFailed,
            reason : `Deploy pipeline exited ${pipelineExitCode}. Containers are unchanged or partially ` +
                     'recreated; the pipeline refuses before mutating when its preflight fails.'
        }
    }

    const services = Object.keys(deployedRevisions),
          arrived  = services.filter(service => (deployedRevisions[service] || '').toLowerCase() === targetRevision.toLowerCase());

    if (services.length > 0 && arrived.length === services.length) {
        return {landed: true, verdict: UPDATE_VERDICT.updateLanded, reason: null}
    }

    const stragglers = services.filter(service => !arrived.includes(service));

    return {
        landed : false,
        verdict: UPDATE_VERDICT.didNotMove,
        reason : `Pipeline reported success but ${stragglers.length ? stragglers.join(', ') : 'no service'} ` +
                 `did not reach ${targetRevision}. A cached clone layer produces exactly this: a green ` +
                 'rebuild that shipped the previous source.'
    }
}

/**
 * @summary Builds the environment handed to the shipped deploy pipeline.
 *
 * The pipeline owns preflight, project pinning and health gating; this caller re-implements none of
 * it and passes identity instead. The compose-file *list* is load-bearing: a real plane is rarely one
 * file, and a single `-f` drops the overlay silently — services come up on the base contract while
 * the operator believes the overlay applied.
 *
 * @param {Object} options
 * @param {Object} options.composeIdentity `{project, configFiles}` discovered from container labels.
 * @param {String} options.targetRevision
 * @param {String} [options.delimiter] Path list delimiter; injectable for cross-platform tests.
 * @returns {Object} Environment overlay for the pipeline process.
 */
export function buildPipelineEnv({composeIdentity, targetRevision, delimiter = ':'} = {}) {
    if (!composeIdentity?.project || !composeIdentity?.configFiles?.length) {
        throw new Error('Compose identity is incomplete — refusing to invoke the pipeline against a guessed topology. ' +
                        'Project and compose-file list are discovered from container labels, never defaulted.')
    }

    return {
        NEO_DEPLOY_COMPOSE_FILE: composeIdentity.configFiles.join(delimiter),
        NEO_DEPLOY_PROJECT_NAME: composeIdentity.project,
        NEO_REF                : targetRevision
    }
}

/**
 * @summary Renders a durable, greppable receipt line for one run.
 * @param {Object} receipt
 * @returns {String}
 */
export function formatReceipt({verdict, from, to, project, services = [], reason} = {}) {
    const parts = [
        `[auto-update] verdict=${verdict}`,
        project ? `project=${project}` : null,
        from ? `from=${from}` : null,
        to ? `to=${to}` : null,
        services.length ? `services=${services.join(',')}` : null,
        reason ? `reason=${reason}` : null
    ];

    return parts.filter(Boolean).join(' ')
}
