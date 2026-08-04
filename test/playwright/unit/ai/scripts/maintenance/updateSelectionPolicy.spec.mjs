import {test, expect} from '@playwright/test';
import {
    auditHotfixObligation,
    buildIneligibilityRecord,
    resolveSelectionPolicy,
    SELECTION_POLICIES,
    surfaceExpiredObligations
} from '../../../../../../ai/scripts/maintenance/updateSelectionPolicy.mjs';

/**
 * The selection half of the update channel.
 *
 * The defect being prevented is ADVERSE SELECTION: the class of fix a lagging plane most needs —
 * starvation, contention, backoff-bound repairs — is precisely the class that never reads as
 * release-worthy at cut time, because its value is invisible until someone is already suffering its
 * absence. A channel whose selection step can silently omit that class fails on its own terms.
 *
 * Every case below is written so a plausible weakening turns it red. The ones that matter most are the
 * two that keep silence out: a reason that passes a presence check while carrying nothing, and a
 * required fix that is neither selected nor recorded.
 */

const A_POLICY = SELECTION_POLICIES.LATEST_COMPATIBLE_STAGED;

/** A well-formed record, so each test can spoil exactly one field. */
function goodRecordInput(overrides = {}) {
    return {
        fixRef   : '#16224',
        reason   : 'no staged candidate carries it; the cut predates the merge',
        owner    : '@release-authority',
        expiresAt: '2026-08-11T00:00:00Z',
        policy   : A_POLICY,
        ...overrides
    }
}

test.describe('updateSelectionPolicy — selection, and the bounded obligation when a fix is omitted', () => {
    test('both graduated policies resolve, and anything else REFUSES rather than defaulting', () => {
        expect(resolveSelectionPolicy(SELECTION_POLICIES.LATEST_COMPATIBLE_STAGED).ok).toBe(true);
        expect(resolveSelectionPolicy(SELECTION_POLICIES.PROMOTED_DIGEST).ok).toBe(true);

        for (const bad of [undefined, null, '', 'rolling', 'latest', 'promoted', 'LATEST-COMPATIBLE-STAGED']) {
            const outcome = resolveSelectionPolicy(bad);

            expect(outcome.ok, `expected refusal for ${JSON.stringify(bad)}`).toBe(false);
            expect(outcome.policy).toBeNull();
            // A refusal with no reason is unactionable — the operator has to know what to declare.
            expect(outcome.reason).toContain('latest-compatible-staged');
        }
    });

    test('the refusal explains why a default would be actively wrong, not merely unknown', () => {
        // Either default causes a distinct real harm; a caller reading only "unknown policy" would
        // reasonably assume picking one is a safe convenience.
        const reason = resolveSelectionPolicy('nonsense').reason;

        expect(reason).toContain('nobody authorised');
        expect(reason).toContain('freezes');
    });

    test('the policy list cannot be widened at runtime to defeat the refusal', () => {
        expect(Object.isFrozen(SELECTION_POLICIES)).toBe(true);
    });

    test('a complete ineligibility record is accepted and normalised', () => {
        const {ok, record, missing} = buildIneligibilityRecord(goodRecordInput({reason: '  spaced out reason  '}));

        expect(ok).toBe(true);
        expect(missing).toEqual([]);
        expect(record.reason).toBe('spaced out reason');
        expect(record.fixRef).toBe('#16224');
    });

    /**
     * Each omitted field is a distinct way the record decays back into the silence it replaces, so
     * each is refused individually rather than by a single truthiness sweep.
     */
    test('every field is mandatory — each omission is refused by name', () => {
        const cases = {
            fixRef   : undefined,
            reason   : undefined,
            owner    : undefined,
            expiresAt: undefined,
            policy   : undefined
        };

        for (const field of Object.keys(cases)) {
            const {ok, missing} = buildIneligibilityRecord(goodRecordInput({[field]: undefined}));

            expect(ok, `expected refusal when ${field} is absent`).toBe(false);
            expect(missing).toContain(field);
        }
    });

    /**
     * THE LOAD-BEARING VALIDATION. "n/a" satisfies a presence check and carries nothing, so a
     * presence-only guard lets the original defect back in through the front door: a record that
     * looks discharged on a dashboard while telling a waiting operator exactly as much as silence did.
     */
    test('a reason that passes a presence check but carries nothing is REFUSED', () => {
        for (const empty of ['n/a', '-', '   ', 'tbd', '?']) {
            const {ok, missing} = buildIneligibilityRecord(goodRecordInput({reason: empty}));

            expect(ok, `expected refusal for reason ${JSON.stringify(empty)}`).toBe(false);
            expect(missing).toContain('reason');
        }
    });

    test('an unparseable expiry is refused — an unreadable bound is an absent bound', () => {
        for (const bad of ['soon', '', 'next week', '2026-13-45T99:99:99Z']) {
            expect(buildIneligibilityRecord(goodRecordInput({expiresAt: bad})).ok).toBe(false)
        }
    });

    test('a record cannot be filed under an unrecognised policy', () => {
        expect(buildIneligibilityRecord(goodRecordInput({policy: 'rolling'})).missing).toContain('policy');
    });

    /**
     * THE MERGED-BUT-UNTAGGED FIXTURE, and the whole contract in one assertion: a required fix is
     * either SELECTED or CARRIES A RECORD. The third state — neither — is the silent skip this lane
     * exists to make impossible, and it must be reported rather than tolerated.
     *
     * The shape is drawn from the measured instance: a fix present in a candidate, in no tag, needed
     * by a plane that could never receive it.
     */
    test('a required fix is either selected or recorded; neither is a SILENT SKIP', () => {
        const requiredFixRefs = ['#16224', '#16404', '#16055'];

        const audit = auditHotfixObligation({
            requiredFixRefs,
            selectedFixRefs     : ['#16404'],
            ineligibilityRecords: [buildIneligibilityRecord(goodRecordInput()).record]
        });

        expect(audit.covered).toEqual(expect.arrayContaining(['#16224', '#16404']));
        expect(audit.silentlySkipped).toEqual(['#16055']);
        expect(audit.compliant).toBe(false);
    });

    test('selection is compliant once every required fix is accounted for either way', () => {
        const audit = auditHotfixObligation({
            requiredFixRefs     : ['#16224', '#16404'],
            selectedFixRefs     : ['#16404'],
            ineligibilityRecords: [buildIneligibilityRecord(goodRecordInput()).record]
        });

        expect(audit.compliant).toBe(true);
        expect(audit.silentlySkipped).toEqual([]);
    });

    /**
     * The obligation attaches to SELECTION under both policies rather than being an ornament on
     * promotion — a shared happy path would let one policy drift into the silent-skip behaviour while
     * the other's spec stayed green.
     */
    test('the obligation holds identically under BOTH policies', () => {
        for (const policy of Object.values(SELECTION_POLICIES)) {
            const built = buildIneligibilityRecord(goodRecordInput({policy}));

            expect(built.ok, `record must be filable under ${policy}`).toBe(true);

            const audit = auditHotfixObligation({
                requiredFixRefs     : ['#16224'],
                selectedFixRefs     : [],
                ineligibilityRecords: [built.record]
            });

            expect(audit.compliant, `obligation must hold under ${policy}`).toBe(true);
        }

        // …and under either policy, an unaccounted fix is still a violation.
        for (const policy of Object.values(SELECTION_POLICIES)) {
            const audit = auditHotfixObligation({
                requiredFixRefs     : ['#16224'],
                selectedFixRefs     : [],
                ineligibilityRecords: [buildIneligibilityRecord(goodRecordInput({policy, fixRef: '#99999'})).record]
            });

            expect(audit.silentlySkipped, `silent skip must be caught under ${policy}`).toEqual(['#16224']);
        }
    });

    test('an empty required set is vacuously compliant, and does not mask a real skip', () => {
        expect(auditHotfixObligation({}).compliant).toBe(true);
        expect(auditHotfixObligation({requiredFixRefs: ['#1']}).silentlySkipped).toEqual(['#1']);
    });

    /**
     * An expiry nobody reads is the same unbounded wait with a timestamp attached. The bound only
     * becomes real when something reports it having passed.
     */
    test('obligations past their expiry are surfaced, and live ones are not', () => {
        const records = [
            buildIneligibilityRecord(goodRecordInput({fixRef: '#old', expiresAt: '2026-08-01T00:00:00Z'})).record,
            buildIneligibilityRecord(goodRecordInput({fixRef: '#new', expiresAt: '2026-09-01T00:00:00Z'})).record
        ];

        const {expired, live, unevaluable} = surfaceExpiredObligations(records, '2026-08-04T00:00:00Z');

        expect(expired.map(row => row.fixRef)).toEqual(['#old']);
        expect(live.map(row => row.fixRef)).toEqual(['#new']);
        expect(unevaluable).toEqual([]);
    });

    test('expiry is inclusive — a record AT its bound is overdue, not live', () => {
        const at        = '2026-08-04T00:00:00Z';
        const {expired} = surfaceExpiredObligations([{fixRef: '#x', expiresAt: at}], at);

        // Exclusive would grant a silent extra window at exactly the moment the bound matters.
        expect(expired).toHaveLength(1);
    });

    /**
     * An unreadable bound must NOT be reported live. Reporting it live would grant an indefinite
     * extension to precisely the malformed records nobody is tracking — the failure mode the expiry
     * was introduced to close, re-entering through bad data instead of absent data.
     */
    test('an unreadable expiry is unevaluable, never live', () => {
        const {expired, live, unevaluable} = surfaceExpiredObligations(
            [{fixRef: '#bad', expiresAt: 'whenever'}],
            '2026-08-04T00:00:00Z'
        );

        expect(live).toEqual([]);
        expect(expired).toEqual([]);
        expect(unevaluable.map(row => row.fixRef)).toEqual(['#bad']);
    });

    test('an unusable evaluation time makes everything unevaluable rather than everything live', () => {
        const records = [{fixRef: '#a', expiresAt: '2026-01-01T00:00:00Z'}];

        expect(surfaceExpiredObligations(records, 'not-a-time').unevaluable).toHaveLength(1);
        expect(surfaceExpiredObligations(records, 'not-a-time').live).toEqual([]);
    });
});
