// Yankees collector tab grouper
// ------------------------------
// The price collector (a Tampermonkey userscript on yankees.mikeboxer.com) opens
// background tabs to Ticketmaster, SeatGeek, StubHub and TickPick to read prices.
// Chrome won't put those tabs in the aggregator's tab group on its own, so this
// tiny extension does it: whenever a marketplace tab appears in the same window
// as a *grouped* yankees.mikeboxer.com tab, it's added to that group.
//
// It only ever touches tabs on those marketplace domains, and only when the
// aggregator tab is already in a group — it never creates groups or moves your
// other tabs.

const AGG = /^https:\/\/yankees\.mikeboxer\.com\//;
const MARKET = /:\/\/([^/]*\.)?(ticketmaster|seatgeek|stubhub|tickpick)\.com(\/|$)/;
const NO_GROUP = -1; // chrome.tabGroups.TAB_GROUP_ID_NONE

function groupInto(groupId, tabId) {
  chrome.tabs.group({ groupId, tabIds: tabId }, () => void chrome.runtime.lastError);
}

// Find a grouped aggregator tab in the given window and add tabId to its group.
function joinAggregatorGroup(windowId, tabId) {
  if (windowId == null) return;
  chrome.tabs.query({ windowId }, (tabs) => {
    if (chrome.runtime.lastError) return;
    const agg = tabs.find(
      (t) => t.url && AGG.test(t.url) && t.groupId != null && t.groupId !== NO_GROUP
    );
    if (agg) groupInto(agg.groupId, tabId);
  });
}

// Fast path: the collector opens its tabs with the aggregator as the opener
// (GM_openInTab setParent). If that opener is grouped, join it immediately.
chrome.tabs.onCreated.addListener((tab) => {
  if (tab.openerTabId == null) return;
  chrome.tabs.get(tab.openerTabId, (opener) => {
    if (chrome.runtime.lastError || !opener || !opener.url || !AGG.test(opener.url)) return;
    if (opener.groupId != null && opener.groupId !== NO_GROUP) groupInto(opener.groupId, tab.id);
  });
});

// Reliable path: once a new tab resolves to a marketplace URL and isn't already
// grouped, pair it with the grouped aggregator tab in the same window.
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (!info.url && info.status !== "loading") return;
  const url = tab.url || tab.pendingUrl || "";
  if (!MARKET.test(url)) return;
  if (tab.groupId != null && tab.groupId !== NO_GROUP) return; // already grouped
  joinAggregatorGroup(tab.windowId, tabId);
});
