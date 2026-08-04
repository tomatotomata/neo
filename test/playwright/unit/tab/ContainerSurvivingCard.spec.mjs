import {setup} from '../../setup.mjs';

setup({
    appConfig: {
        name: 'TabContainerSurvivingCardTest'
    }
});

import {test, expect} from '@playwright/test';
import Neo            from '../../../../src/Neo.mjs';
import * as core      from '../../../../src/core/_export.mjs';
import Component      from '../../../../src/component/Base.mjs';
import TabContainer   from '../../../../src/tab/Container.mjs';
import '../../../../src/manager/Instance.mjs';

/**
 * @summary When the ACTIVE tab at index 0 leaves, the surviving sibling must be presented.
 *
 * The observed failure is a tab header rendered over an empty body: the region keeps its remaining
 * button while the surviving card's DOM is absent, and it persists across frames rather than
 * resolving as a staging transient.
 *
 * The arming condition is a conjunction, which is why this is not caught by ordinary tab usage:
 * the departing item must be BOTH at index 0 AND the active one. `removeAt` computes the next active
 * index as `activeIndex - 1` with no clamp, so removing index 0 while active yields **-1** — an index
 * no item can match. The survivor then fails `isActiveIndex` in the card layout, and the
 * `delete vdom.removeDom` that would have revealed it lives only in the active branch.
 *
 * `removeInactiveCards` defaults to true on both the container and the layout, so the survivor is
 * already carrying `removeDom: true` from when it was the inactive sibling. Nothing clears it.
 *
 * Each case below carries its own control, because "the survivor is hidden" and "everything is
 * hidden" would otherwise be indistinguishable.
 */

/**
 * Builds a two-tab container with the first tab active — the staged shape of the affected region.
 * @returns {Object} `{tabs, cards}`
 */
function twoTabsFirstActive() {
    const tabs = Neo.create(TabContainer, {
        activeIndex: 0,
        items      : [
            {header: {text: 'Metrics'}, module: Component},
            {header: {text: 'Audit'},   module: Component}
        ]
    });

    return {tabs, cards: [...tabs.getCardContainer().items]}
}

test.describe('Neo.tab.Container — the surviving card after the active sibling leaves', () => {
    /**
     * The control. Establishes that the fixture genuinely marks the inactive card removed, so the
     * post-removal assertion below is measuring a state change rather than a fixture that never
     * had a removal marker in the first place.
     */
    test('the inactive sibling starts out DOM-removed — the precondition the defect strands', () => {
        const {tabs, cards} = twoTabsFirstActive();

        expect(tabs.removeInactiveCards).toBe(true);
        expect(tabs.activeIndex).toBe(0);
        expect(cards).toHaveLength(2);

        // Card 1 (Audit) is inactive, so it carries the removal marker. Card 0 must NOT — otherwise
        // every assertion about "the survivor is still removed" would be vacuously true.
        expect(cards[1].vdom.removeDom).toBe(true);
        expect(cards[0].vdom.removeDom).toBeFalsy();
    });

    /**
     * THE WITNESS. Atomic cross-parent move — the tear-out path — removing the active index-0 tab.
     */
    test('removing the ACTIVE index-0 tab leaves the survivor presentable, not stranded', () => {
        const {tabs, cards} = twoTabsFirstActive(),
              survivor      = cards[1];

        // The tear-out: silent + keepMounted, the atomic cross-parent move contract.
        tabs.removeAt(0, false, true, true);

        expect(tabs.getCardContainer().items).toHaveLength(1);
        expect(tabs.getCardContainer().items[0]).toBe(survivor);

        // An index no item can match. -1 is not "no selection" here — the region still holds a tab,
        // so the only correct answer is the survivor's new index.
        expect(tabs.activeIndex, 'activeIndex must not fall below the first remaining item').toBe(0);
        expect(tabs.getCardContainer().layout.activeIndex).toBe(0);

        // The visible half of the two-surface trap: the button renders, so the header appears...
        expect(tabs.getTabBar().items).toHaveLength(1);

        // ...and this is the half that does not. A stale removal marker on the only remaining card
        // is precisely "tab header over an empty body".
        expect(survivor.vdom.removeDom, 'the surviving card must not keep a stale removal marker').toBeFalsy();
    });

    /**
     * Control in the other direction: removing the NON-active sibling must be unaffected. Without
     * this, a fix that simply stopped decrementing would pass the witness while breaking the
     * ordinary case.
     */
    test('removing the INACTIVE sibling leaves the active card untouched', () => {
        const {tabs, cards} = twoTabsFirstActive(),
              stayingActive = cards[0];

        tabs.removeAt(1, false, true, true);

        expect(tabs.activeIndex).toBe(0);
        expect(tabs.getCardContainer().items[0]).toBe(stayingActive);
        expect(stayingActive.vdom.removeDom).toBeFalsy();
    });

    /**
     * The decrement is CORRECT when a lower-indexed tab leaves — the survivor's index really did
     * shift down by one. A fix must preserve this, so it is pinned rather than left implicit.
     */
    test('removing a tab BELOW the active one still shifts the active index down', () => {
        const tabs = Neo.create(TabContainer, {
            activeIndex: 2,
            items      : [
                {header: {text: 'A'}, module: Component},
                {header: {text: 'B'}, module: Component},
                {header: {text: 'C'}, module: Component}
            ]
        });

        const active = tabs.getCardContainer().items[2];

        tabs.removeAt(0, false, true, true);

        expect(tabs.activeIndex).toBe(1);
        expect(tabs.getCardContainer().items[1]).toBe(active);
    });
});
