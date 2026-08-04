/**
 * @module ai/scripts/maintenance/updateSelectionPolicy
 * @summary The selection half of the update channel: which staged cohort a target takes at a window,
 * and — when a required fix is NOT taken — the bounded, owned, expiring record that says so out loud.
 *
 * ## The failure this exists to prevent
 *
 * A selection step can silently omit the class of fix a lagging plane most needs. Starvation,
 * contention and backoff-bound repairs never read as release-worthy at cut time, because their value
 * is invisible until someone is already suffering their absence.
 *
 * The measured instance: a capped-backoff fix merged to `dev`, `git tag --contains` returned empty,
 * and a plane several hundred commits behind needed exactly that fix and could never receive it. That
 * is not a slow channel, it is an ADVERSELY SELECTED one — the omission correlates with need.
 *
 * ## Why the obligation attaches to SELECTION, under both policies
 *
 * Without a bounded obligation, *"nobody promoted it"* and *"it is not needed"* are indistinguishable
 * from the plane's side, and it waits indefinitely on the first while being told the second. The
 * obligation is what makes "no candidate carries this" LOUD and TIME-LIMITED rather than a silent
 * terminal.
 *
 * It attaches to selection under BOTH policies — rolling and promoting — rather than being an ornament
 * on promotion. The alternative shape ("stage continuously, tag the activation points") was refuted
 * twice for exactly this: it relocates the obligation one layer later without bounding it, which
 * reproduces the omission somewhere less visible.
 *
 * ## Selects and records only
 *
 * This module never mutates a container and never resolves a revision. Mutation belongs to the
 * activation kernel; candidate production and retention belong to the availability half. A selection
 * BINDS an already-staged exact identity — re-resolving or rebuilding at activation is a failure, not
 * a fallback, because it silently substitutes a different artifact for the one that was judged.
 */

/**
 * @summary The two policies the graduated shape admits.
 *
 * Frozen because an unrecognised policy must REFUSE rather than fall back (see
 * {@link resolveSelectionPolicy}), and a mutable list would let a caller widen the set at runtime and
 * defeat that refusal.
 */
export const SELECTION_POLICIES = Object.freeze({
    /** Take the newest staged cohort admissible for this target. */
    LATEST_COMPATIBLE_STAGED: 'latest-compatible-staged',
    /** A release authority binds one already-staged exact digest. */
    PROMOTED_DIGEST: 'promoted-digest'
});

const KNOWN_POLICIES = Object.freeze(Object.values(SELECTION_POLICIES));

/**
 * @summary Resolves a declared policy, refusing anything unrecognised.
 *
 * An unknown policy REFUSES rather than defaulting, and the reasoning mirrors the admissibility
 * predicate's unknown-axis rule: defaulting picks a behaviour for the case we understand least. Here
 * it is worse than there, because either default is actively wrong — silently rolling when a target
 * expected supervised promotion moves a plane nobody authorised, and silently promoting when it
 * expected rolling freezes a plane that was meant to keep up.
 *
 * @param {String|null} policy The target's declared policy.
 * @returns {{ok: Boolean, policy: String|null, reason: String|null}}
 */
export function resolveSelectionPolicy(policy) {
    if (KNOWN_POLICIES.includes(policy)) {
        return {ok: true, policy, reason: null}
    }

    const named = policy === undefined || policy === null || policy === ''
        ? 'no policy declared'
        : `unrecognised policy ${JSON.stringify(policy)}`;

    return {
        ok    : false,
        policy: null,
        reason: `${named}. Selection refuses rather than defaulting: rolling when promotion was ` +
            `expected moves a plane nobody authorised, and promoting when rolling was expected ` +
            `freezes one meant to keep up. Declare one of: ${KNOWN_POLICIES.join(', ')}.`
    }
}

/**
 * @summary Whether a value is a usable ISO timestamp.
 * @param {*} value
 * @returns {Boolean}
 */
function isUsableTimestamp(value) {
    return typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Date.parse(value))
}

/**
 * @summary Builds the bounded ineligibility record for a required fix that was NOT selected.
 *
 * Every field is mandatory and the validation is deliberately strict, because each optional field is a
 * way the record degrades back into the silence it replaces:
 *
 * - **no reason** — indistinguishable from "not needed", which is the original defect verbatim
 * - **no owner** — nobody is answerable, so it is a note rather than an obligation
 * - **no expiry** — unbounded, so "we will get to it" never becomes false and never surfaces
 *
 * A record missing any of them is refused rather than stored half-formed. A half-formed obligation is
 * worse than a missing one: it looks discharged on a dashboard while binding no one.
 *
 * @param {Object} options
 * @param {String} options.fixRef Identifier of the required fix that was not selected.
 * @param {String} options.reason Why it was not selected, in terms a waiting operator can act on.
 * @param {String} options.owner Who is answerable for resolving it.
 * @param {String} options.expiresAt ISO timestamp after which the obligation is overdue.
 * @param {String} options.policy The policy in force when the decision was taken.
 * @returns {{ok: Boolean, record: Object|null, missing: String[]}}
 */
export function buildIneligibilityRecord({fixRef, reason, owner, expiresAt, policy} = {}) {
    const missing = [];

    if (!fixRef || typeof fixRef !== 'string') {
        missing.push('fixRef')
    }

    // A reason must be substantive. "n/a" or "-" satisfies a presence check while carrying nothing,
    // and a presence check is what lets the silence back in through the front door.
    if (!reason || typeof reason !== 'string' || reason.trim().length < 8) {
        missing.push('reason')
    }

    if (!owner || typeof owner !== 'string') {
        missing.push('owner')
    }

    if (!isUsableTimestamp(expiresAt)) {
        missing.push('expiresAt')
    }

    if (!KNOWN_POLICIES.includes(policy)) {
        missing.push('policy')
    }

    if (missing.length > 0) {
        return {ok: false, record: null, missing}
    }

    return {
        ok     : true,
        missing: [],
        record : {fixRef, reason: reason.trim(), owner, expiresAt, policy}
    }
}

/**
 * @summary The fail-closed rule: a required fix is either SELECTED or carries a bounded record.
 *
 * This is the whole contract in one predicate, and the third state is the defect. A required fix that
 * is neither in the selected cohort nor covered by an ineligibility record is a SILENT SKIP — the
 * exact failure the lane exists to make impossible — so it is reported as a violation rather than
 * tolerated.
 *
 * Note the asymmetry with the admissibility predicate: there, an unknown resolves to "not admissible"
 * and refuses to move a plane. Here, an unaccounted required fix does not refuse the selection — it
 * refuses to call it COMPLIANT. Selection may still proceed under an operator's judgement; what it may
 * not do is proceed while claiming nothing was omitted.
 *
 * @param {Object} options
 * @param {String[]} options.requiredFixRefs Fixes the target is known to need.
 * @param {String[]} options.selectedFixRefs Fixes carried by the cohort actually selected.
 * @param {Object[]} options.ineligibilityRecords Records produced for non-selected fixes.
 * @returns {{compliant: Boolean, covered: String[], silentlySkipped: String[]}}
 *   `silentlySkipped` names each required fix that is neither selected nor recorded.
 */
export function auditHotfixObligation({requiredFixRefs = [], selectedFixRefs = [], ineligibilityRecords = []} = {}) {
    const selected = new Set(selectedFixRefs),
          recorded = new Set(ineligibilityRecords.map(record => record?.fixRef).filter(Boolean));

    const covered         = [],
          silentlySkipped = [];

    for (const fixRef of requiredFixRefs) {
        if (selected.has(fixRef) || recorded.has(fixRef)) {
            covered.push(fixRef)
        } else {
            silentlySkipped.push(fixRef)
        }
    }

    return {compliant: silentlySkipped.length === 0, covered, silentlySkipped}
}

/**
 * @summary Surfaces obligations that reached their expiry without being resolved.
 *
 * An expiry nobody reads is the same unbounded wait with a timestamp attached, so the record's bound
 * only becomes real at the moment something reports it having passed.
 *
 * `now` is injected rather than read from the clock so a caller can evaluate a window other than the
 * present — and so this stays a pure function that a test can pin without freezing time.
 *
 * @param {Object[]} records
 * @param {String} now ISO timestamp to evaluate against.
 * @returns {{expired: Object[], live: Object[], unevaluable: Object[]}}
 *   `unevaluable` carries records whose expiry could not be parsed — they are NOT reported live, since
 *   an unreadable bound is an absent bound and reporting it as live would grant it an indefinite one.
 */
export function surfaceExpiredObligations(records = [], now) {
    const expired     = [],
          live        = [],
          unevaluable = [];

    if (!isUsableTimestamp(now)) {
        return {expired: [], live: [], unevaluable: [...records]}
    }

    const nowMs = Date.parse(now);

    for (const record of records) {
        if (!isUsableTimestamp(record?.expiresAt)) {
            unevaluable.push(record);
            continue
        }

        (Date.parse(record.expiresAt) <= nowMs ? expired : live).push(record)
    }

    return {expired, live, unevaluable}
}
