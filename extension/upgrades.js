async function upgradeDocuments(tabId) {
  await contentIn(tabId);
  const results = await api.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: () => ({ document: window.__safariHarnessFrame ?? null, url: location.href }),
  });
  return results.filter((result) => result.result && typeof result.result.document === "string").sort((a, b) => a.frameId - b.frameId);
}

async function upgradeDocumentId(tabId) {
  const documents = await upgradeDocuments(tabId);
  if (!documents.some((result) => result.frameId === 0)) return undefined;
  return documentDigest(documents);
}

async function documentDigest(documents) {
  const bytes = new TextEncoder().encode(JSON.stringify(documents.map((result) => [result.frameId, result.result.document])));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

async function upgradeParentPoint(tabId, frameId, initial, deadline, candidates) {
  let point = initial;
  let childFrame = frameId;
  const visited = new Set([childFrame]);
  while (childFrame !== 0) {
    let parent;
    for (const candidate of candidates) {
      if (visited.has(candidate)) continue;
      const result = await toTab(tabId, "assertFrameClickable", [point.frame, { x: point.x, y: point.y }], deadline - Date.now(), candidate);
      if (result?.error) throw new Error(result.error);
      if (result?.value?.found === true) {
        if (result.value.blocker) throw new Error(candidate === 0 ? result.value.blocker : prefixed({ error: result.value.blocker }, candidate).error);
        parent = candidate;
        point = result.value;
        break;
      }
    }
    if (parent === undefined) throw new Error("the containing frame could not be checked safely; read the page again before acting");
    childFrame = parent;
    visited.add(parent);
  }
}

// A frame click's parent checks run before any event goes, so a blocker
// they find sent nothing (UNSENT in content.js).
async function upgradeFrameClick(tabId, op, args, deadline, frameId, kept) {
  if (frameId === 0 || !(op === "click" || op === "downloadClick" || op === "select" && args[1] !== undefined)) return;
  const candidates = [0, ...(await frameTokens(tabId, deadline)).values()];
  const probe = await toTab(tabId, "clickProbe", [args[0], op === "select" ? "select" : "click", op === "click" ? args[1] : undefined], timeLeft(deadline), frameId, kept, false, deadline);
  if (probe?.error) return probe;
  if (op === "click" && args[1]?.dismiss === true && probe?.value?.guardedDismiss) return probe;
  try {
    await upgradeParentPoint(tabId, frameId, probe.value, deadline, candidates);
  } catch (error) {
    return { error: error.message, failure: { code: "stale_view", effect: "none" } };
  }
  return probe;
}
