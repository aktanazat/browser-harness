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
  const bytes = new TextEncoder().encode(JSON.stringify(documents.map((result) => [result.frameId, result.result.document])));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

async function upgradeParentPoint(tabId, frameId, initial, deadline, candidates, scroll = true) {
  let point = initial;
  let childFrame = frameId;
  const chain = [{ frame: frameId, document: point.frame }];
  const visited = new Set([childFrame]);
  while (childFrame !== 0) {
    let parent;
    for (const candidate of candidates) {
      if (visited.has(candidate)) continue;
      const result = await toTab(tabId, "assertFrameClickable", [point.frame, { x: point.x, y: point.y }, { scroll }], deadline - Date.now(), candidate);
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
    chain.push({ frame: parent, document: point.frame });
  }
  return { point: { x: point.x, y: point.y }, chain };
}

// A frame click's parent checks run before any event goes, so a blocker
// they find sent nothing (UNSENT in content.js).
async function upgradeFrameClick(tabId, op, args, deadline, frameId, kept) {
  if (frameId === 0 || !(op === "click" || op === "downloadClick" || op === "select" && args[1] !== undefined)) return;
  const candidates = [0, ...(await frameTokens(tabId)).values()];
  const probe = await toTab(tabId, "clickProbe", [args[0], op === "select" ? "select" : "click", op === "click" ? args[1] : undefined], deadline - Date.now(), frameId, kept);
  if (probe?.error) return probe;
  try {
    await upgradeParentPoint(tabId, frameId, probe.value, deadline, candidates);
  } catch (error) {
    return { error: error.message, failure: { code: "stale_view", effect: "none" } };
  }
  return probe;
}

async function upgradeNativePreflight(tabId, options) {
  if (options.do !== "drag" && options.do !== "paste") throw new Error("native preflight takes drag or paste");
  const source = frameOf([options.ref]);
  const target = frameOf([options.target]);
  const frameId = source.frameId;
  if (options.target !== undefined && target.frameId !== frameId) throw new Error("drag endpoints must be in the same frame; use two refs from that frame or top-page coordinates");
  if (frameId !== 0 && (options.x !== undefined || options.y !== undefined || options.targetX !== undefined || options.targetY !== undefined)) throw new Error("embedded-frame drag needs two refs from that frame; coordinates name the top viewport");
  const deadline = Date.now() + 10000;
  const document = await upgradeDocumentId(tabId);
  if (!document) throw new Error("read this page first so safari can identify its document");
  const localOptions = { kind: options.do, ref: source.args[0], target: target.args[0], x: options.x, y: options.y, targetX: options.targetX, targetY: options.targetY, ...(options.expected ? { expected: options.expected.local } : {}) };
  const probe = await toTab(tabId, "nativeProbe", [localOptions], deadline - Date.now(), frameId);
  if (probe?.error) throw new Error(probe.error);
  const local = probe?.value;
  if (!local?.from || typeof local.document !== "string") throw new Error("the native target did not return a safe point");
  const candidates = frameId === 0 ? [0] : [0, ...(await frameTokens(tabId)).values()];
  const from = await upgradeParentPoint(tabId, frameId, { ...local.from, frame: local.document }, deadline, candidates, false);
  const to = local.to ? await upgradeParentPoint(tabId, frameId, { ...local.to, frame: local.document }, deadline, candidates, false) : undefined;
  if (to && JSON.stringify(from.chain) !== JSON.stringify(to.chain)) throw new Error("the drag's containing document changed during preparation");
  const [top] = await api.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: () => ({ document: window.__safariHarnessFrame, innerWidth, innerHeight }) });
  if (!top?.result || top.result.document !== from.chain.at(-1).document || await upgradeDocumentId(tabId) !== document) throw new Error("the page changed during native input preparation");
  const result = { document, innerWidth: top.result.innerWidth, innerHeight: top.result.innerHeight, from: from.point, ...(to ? { to: to.point } : {}), ...(local.focus ? { focus: local.focus } : {}), inputFrame: frameId, local, binding: { tab: tabId, frame: frameId, chain: from.chain } };
  if (options.expected && JSON.stringify(result) !== JSON.stringify(options.expected)) throw new Error("the native target or its containing viewport changed before input");
  return result;
}
