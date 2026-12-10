import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

function fixture() {
  const home = mkdtempSync("/private/var/tmp/imessage-files-");
  homes.push(home);
  const folder = join(home, "Library", "Messages");
  mkdirSync(folder, { recursive: true });
  const db = new Database(join(folder, "chat.db"));
  db.exec(`
    CREATE TABLE chat (guid TEXT, chat_identifier TEXT, display_name TEXT, service_name TEXT, style INTEGER);
    CREATE TABLE handle (id TEXT);
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    CREATE TABLE message (guid TEXT, date INTEGER, is_from_me INTEGER, text TEXT, attributedBody BLOB,
      cache_has_attachments INTEGER, handle_id INTEGER, item_type INTEGER, associated_message_type INTEGER,
      thread_originator_guid TEXT, associated_message_guid TEXT, associated_message_emoji TEXT);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER);
    CREATE TABLE attachment (guid TEXT, transfer_name TEXT, mime_type TEXT, total_bytes INTEGER,
      filename TEXT, transfer_state INTEGER, hide_attachment INTEGER);
    CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
    INSERT INTO chat VALUES ('iMessage;-;fixture@example.com','fixture@example.com',NULL,'iMessage',45);
    INSERT INTO handle VALUES ('fixture@example.com');
    INSERT INTO chat_handle_join VALUES (1,1);
    INSERT INTO message VALUES ('AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA',812678400000000000,0,'photos',NULL,1,1,0,0,NULL,NULL,NULL);
    INSERT INTO chat_message_join VALUES (1,1,812678400000000000);
    INSERT INTO attachment VALUES ('local','photo.jpg','image/jpeg',5,'~/Library/Messages/photo.jpg',0,0);
    INSERT INTO attachment VALUES ('cloud','cloud.jpg','image/jpeg',5,'~/Library/Messages/missing.jpg',5,0);
    INSERT INTO attachment VALUES ('preview','preview.pluginPayloadAttachment',NULL,5,NULL,5,1);
    INSERT INTO message_attachment_join VALUES (1,1),(1,2),(1,3);
  `);
  writeFileSync(join(folder, "photo.jpg"), "photo");
  return { home, db, folder };
}

async function invoke(home: string, tool: string, args: Record<string, unknown>, modulePath = join(import.meta.dir, "imessage.ts"), setup = "") {
  const code = `import { IMESSAGE_TOOLS } from ${JSON.stringify(modulePath)};
    ${setup}
    const {tool,args} = JSON.parse(await Bun.stdin.text());
    try { console.log(JSON.stringify(await IMESSAGE_TOOLS[tool].run(args))); }
    catch (error) { console.error(error.message); process.exitCode = 1; }`;
  const child = Bun.spawn([process.execPath, "-e", code], {
    env: { ...process.env, HOME: home }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  child.stdin.write(JSON.stringify({ tool, args }));
  child.stdin.end();
  const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { status, value: stdout ? JSON.parse(stdout) : null, error: stderr.trim() };
}

test("history distinguishes real local files from offloaded files and hidden previews", async () => {
  const { home, db, folder } = fixture();
  db.close();
  const result = await invoke(home, "imessage_history", { chat: "iMessage;-;fixture@example.com" });
  expect(result.error).toBe("");
  expect(result.status).toBe(0);
  expect(result.value.messages[0].files).toEqual([
    { id: "local", name: "photo.jpg", mime: "image/jpeg", bytes: 5, downloaded: true, path: join(folder, "photo.jpg") },
    { id: "cloud", name: "cloud.jpg", mime: "image/jpeg", bytes: 5, downloaded: false },
  ]);
});

// A reaction someone took back must not be reported as standing; taking
// one back from a part of a message leaves the same one on another part,
// and another device's clock can date a reaction before its message.
test("history shows what a reply answers and only the reactions still standing", async () => {
  const { home, db } = fixture();
  db.exec(`
    INSERT INTO message VALUES ('CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC',812678400000000010,1,'nice',NULL,0,0,0,0,'AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA',NULL,NULL);
    INSERT INTO message VALUES ('R1',812678399000000000,0,NULL,NULL,0,1,0,2001,NULL,'p:0/AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA',NULL);
    INSERT INTO message VALUES ('R2',812678400000000030,1,NULL,NULL,0,0,0,2000,NULL,'p:0/AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA',NULL);
    INSERT INTO message VALUES ('R3',812678400000000035,1,NULL,NULL,0,0,0,2000,NULL,'p:1/AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA',NULL);
    INSERT INTO message VALUES ('R4',812678400000000040,1,NULL,NULL,0,0,0,3000,NULL,'p:1/AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA',NULL);
    INSERT INTO message VALUES ('R5',812678400000000045,0,NULL,NULL,0,1,0,2003,NULL,'p:0/AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA',NULL);
    INSERT INTO message VALUES ('R6',812678400000000046,0,NULL,NULL,0,1,0,3003,NULL,'p:0/AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA',NULL);
    INSERT INTO message VALUES ('R7',812678400000000050,0,NULL,NULL,0,1,0,2006,NULL,'bp:CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC','★');
    INSERT INTO chat_message_join VALUES (1,2,812678400000000010),(1,3,812678399000000000),(1,4,812678400000000030),(1,5,812678400000000035),(1,6,812678400000000040),(1,7,812678400000000045),(1,8,812678400000000046),(1,9,812678400000000050);
  `);
  db.close();
  const result = await invoke(home, "imessage_history", { chat: "iMessage;-;fixture@example.com" });
  expect(result.error).toBe("");
  expect(result.value.messages).toHaveLength(2);
  const [photos, reply] = result.value.messages;
  expect(photos.reactions).toEqual([{ from: "fixture@example.com", reaction: "liked" }, { from: "me", reaction: "loved" }]);
  expect(reply.replyTo).toEqual({ rowid: 1, from: "fixture@example.com", text: "photos" });
  expect(reply.reactions).toEqual([{ from: "fixture@example.com", reaction: "★" }]);
});

// Messages on macOS before 11 has no reply column, before 15 no emoji one.
test("history and search still read a Messages database without reply or emoji columns", async () => {
  const { home, db } = fixture();
  db.exec(`
    INSERT INTO message VALUES ('R1',812678400000000020,0,NULL,NULL,0,1,0,2001,NULL,'p:0/AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA',NULL);
    INSERT INTO chat_message_join VALUES (1,2,812678400000000020);
    ALTER TABLE message DROP COLUMN thread_originator_guid;
    ALTER TABLE message DROP COLUMN associated_message_emoji;
  `);
  db.close();
  const history = await invoke(home, "imessage_history", { chat: "iMessage;-;fixture@example.com" });
  expect(history.error).toBe("");
  expect(history.value.messages.map((m: { text: string; reactions?: unknown }) => [m.text, m.reactions])).toEqual([["photos", [{ from: "fixture@example.com", reaction: "liked" }]]]);
  const search = await invoke(home, "imessage_search", { text: "photos", days: 36500 });
  expect(search.error).toBe("");
  expect(search.value.map((m: { text: string }) => m.text)).toEqual(["photos"]);
});

test("saving two same-named attachments preserves both files and an existing destination", async () => {
  const { home, db, folder } = fixture();
  db.exec("UPDATE attachment SET filename='~/Library/Messages/second.jpg', transfer_name='../photo.jpg' WHERE guid='cloud'");
  db.close();
  writeFileSync(join(folder, "second.jpg"), "other");
  const out = join(home, "saved");
  mkdirSync(out);
  writeFileSync(join(out, "photo.jpg"), "existing");
  const result = await invoke(home, "imessage_files", { ids: ["local", "cloud", "local"], out });
  expect(result.status).toBe(0);
  expect(result.value.files.map((file: { path: string }) => readFileSync(file.path, "utf8"))).toEqual(["photo", "other"]);
  expect(result.value.files.map((file: { path: string }) => dirname(file.path))).toEqual([out, out]);
  expect(readFileSync(join(out, "photo.jpg"), "utf8")).toBe("existing");
});

test("an unknown attachment prevents saving the rest of a requested batch", async () => {
  const { home, db } = fixture();
  db.close();
  const out = join(home, "saved");
  const result = await invoke(home, "imessage_files", { ids: ["local", "unknown"], out });
  expect(result.status).toBe(1);
  expect(result.error).toContain("no visible Messages attachment: unknown");
  expect(existsSync(out)).toBe(false);
});

test("each offloaded attachment request authorizes only the exact message even when nearby messages share a minute and filename", async () => {
  const { home, db, folder } = fixture();
  db.exec(`
    UPDATE attachment SET transfer_state=6 WHERE guid='cloud';
    INSERT INTO message VALUES ('BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB',812678400000000010,0,'other photo',NULL,1,1,0,0,NULL,NULL,NULL);
    INSERT INTO chat_message_join VALUES (1,2,812678400000000010);
    INSERT INTO attachment VALUES ('other','cloud.jpg','image/jpeg',5,'~/Library/Messages/missing-other.jpg',0,0);
    INSERT INTO message_attachment_join VALUES (2,4);
  `);
  db.close();
  const runtime = join(home, "fixture-runtime");
  mkdirSync(join(runtime, "daemon"), { recursive: true });
  mkdirSync(join(runtime, "scripts"));
  for (const file of ["imessage.ts", "failures.ts"]) copyFileSync(join(import.meta.dir, file), join(runtime, "daemon", file));
  const recorded = join(home, "attachment-requests.jsonl");
  writeFileSync(join(runtime, "scripts", "attachments"), `#!${process.execPath}
import { appendFileSync, writeFileSync } from "node:fs";
if (process.argv[2] !== "fetch") throw new Error("unexpected native request");
const request = JSON.parse(await Bun.stdin.text());
appendFileSync(${JSON.stringify(recorded)}, JSON.stringify(request) + "\\n");
const first = request.guid === "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";
if (!first) writeFileSync(${JSON.stringify(folder)} + "/missing-other.jpg", "photo");
console.log(JSON.stringify({ pressed: [first ? "cloud" : "other"] }));
`, { mode: 0o700 });
  const result = await invoke(home, "imessage_files", { ids: ["cloud", "other"] }, join(runtime, "daemon", "imessage.ts"), `
    const { Database } = await import("bun:sqlite");
    Bun.sleep = async () => {
      const db = new Database(${JSON.stringify(join(folder, "chat.db"))});
      db.exec("UPDATE attachment SET transfer_state=0 WHERE guid='cloud'");
      db.close();
      await Bun.write(${JSON.stringify(join(folder, "missing.jpg"))}, "photo");
    };
  `);
  expect(result.status).toBe(0);
  expect(result.value.files.map((f: { id: string }) => f.id)).toEqual(["cloud", "other"]);
  const requests = readFileSync(recorded, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(requests.map(r => [r.guid, r.file.id])).toEqual([
    ["AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA", "cloud"],
    ["BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB", "other"],
  ]);
});

// Until 12-09 a download still under way after 120 s failed, and the helper was not told its time.
test("a download that keeps moving past 120 s is waited for, and the helper is told its time", async () => {
  const { home, db, folder } = fixture();
  db.exec("UPDATE attachment SET transfer_state=1 WHERE guid='cloud'");
  db.close();
  const runtime = join(home, "fixture-runtime");
  mkdirSync(join(runtime, "daemon"), { recursive: true });
  mkdirSync(join(runtime, "scripts"));
  for (const file of ["imessage.ts", "failures.ts"]) copyFileSync(join(import.meta.dir, file), join(runtime, "daemon", file));
  const recorded = join(home, "attachment-requests.jsonl");
  writeFileSync(join(runtime, "scripts", "attachments"), `#!${process.execPath}
import { appendFileSync } from "node:fs";
if (process.argv[2] !== "fetch") throw new Error("unexpected native request");
appendFileSync(${JSON.stringify(recorded)}, await Bun.stdin.text() + "\\n");
console.log(JSON.stringify({ pressed: ["cloud"] }));
`, { mode: 0o700 });
  // Each wait is a minute; the file grows by a byte each, and is whole after six.
  const result = await invoke(home, "imessage_files", { ids: ["cloud"] }, join(runtime, "daemon", "imessage.ts"), `
    const { Database } = await import("bun:sqlite");
    const { writeFileSync } = await import("node:fs");
    let now = Date.now();
    Date.now = () => now;
    let waits = 0;
    Bun.sleep = async () => {
      now += 60_000;
      waits++;
      writeFileSync(${JSON.stringify(join(folder, "missing.jpg"))}, "photo".slice(0, Math.min(waits, 5)));
      if (waits >= 6) {
        const db = new Database(${JSON.stringify(join(folder, "chat.db"))});
        db.exec("UPDATE attachment SET transfer_state=5 WHERE guid='cloud'");
        db.close();
      }
    };
  `);
  expect(result.error).toBe("");
  expect(result.value.files.map((f: { id: string; downloaded: boolean }) => [f.id, f.downloaded])).toEqual([["cloud", true]]);
  expect(JSON.parse(readFileSync(recorded, "utf8").trim()).timeoutMs).toBe(19000);
});

// Until 12-09 a wait for a code was cut to 90 s whatever the caller asked.
test("a wait for a code lasts as long as the caller asks, past 90 s", async () => {
  const { home, db, folder } = fixture();
  db.close();
  const result = await invoke(home, "imessage_wait_code", { seconds: 200 }, undefined, `
    const { Database } = await import("bun:sqlite");
    const start = Date.now();
    let now = start;
    Date.now = () => now;
    Bun.sleep = async () => {
      now += 10_000;
      if (now - start === 150_000) {
        const db = new Database(${JSON.stringify(join(folder, "chat.db"))});
        db.query("INSERT INTO message VALUES ('CODE',?,0,'Your verification code is 482913',NULL,0,1,0,0,NULL,NULL,NULL)").run((now - Date.UTC(2001, 0, 1)) * 1e6);
        db.exec("INSERT INTO chat_message_join VALUES (1,2,0)");
        db.close();
      }
    };
  `);
  expect(result.error).toBe("");
  expect(result.value).toMatchObject({ status: "received", code: "482913" });
});

// On 10-07 and 10-12 agents searched one conversation's texts by naming
// it, four times, and each call failed: search took no chat.
test("a search with a chat finds the words in that conversation only", async () => {
  const { home, db } = fixture();
  db.exec(`
    INSERT INTO chat VALUES ('iMessage;-;other@example.com','other@example.com',NULL,'iMessage',45);
    INSERT INTO handle VALUES ('other@example.com');
    INSERT INTO chat_handle_join VALUES (2,2);
    INSERT INTO message VALUES ('BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB',812678400000000001,0,'more photos',NULL,0,2,0,0,NULL,NULL,NULL);
    INSERT INTO chat_message_join VALUES (2,2,812678400000000001);
  `);
  db.close();
  const all = await invoke(home, "imessage_search", { text: "photos", days: 36500 });
  const one = await invoke(home, "imessage_search", { text: "photos", chat: "other@example.com", days: 36500 });
  expect(all.value.map((m: { text: string }) => m.text)).toEqual(["more photos", "photos"]);
  expect(one.value.map((m: { text: string }) => m.text)).toEqual(["more photos"]);
  const cli = Bun.spawn([process.execPath, join(import.meta.dir, "..", "cli", "browser.ts"), "imessage", "search", "photos", "--chat", "other@example.com", "--days", "36500", "--json"], {
    env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe",
  });
  const [printed] = await Promise.all([new Response(cli.stdout).text(), cli.exited]);
  expect(JSON.parse(printed).map((m: { text: string }) => m.text)).toEqual(["more photos"]);
});

test("search reads only the selected chat and sender until it has decoded enough hits", async () => {
  const { home, db } = fixture();
  db.exec(`
    INSERT INTO chat VALUES ('iMessage;-;other@example.com','other@example.com',NULL,'iMessage',45);
    INSERT INTO handle VALUES ('+1 (530) 555-0123'), ('530-555-0123');
    INSERT INTO chat_handle_join VALUES (2,2);
  `);
  const add = db.query("INSERT INTO message VALUES (?, ?, ?, ?, ?, 0, ?, 0, 0, NULL, NULL, NULL) RETURNING rowid");
  const place = db.query("INSERT INTO chat_message_join VALUES (?, ?, ?)");
  for (const [i, [chat, sender, mine, text]] of ([[2, 2, 0, "older photos"], [2, 3, 0, "wanted photos"], [2, 2, 0, "no match"], [1, 2, 0, "wrong chat photos"], [2, 1, 0, "wrong sender photos"], [2, 2, 1, "outgoing photos"]] as const).entries()) {
    const date = 812678400000000000 + 1000 * (i + 1);
    const body = Buffer.concat([Buffer.from("NSString+"), Buffer.of(text.length), Buffer.from(text)]);
    const row = add.get(`test-message-${i}`, date, mine, null, body, sender) as { rowid: number };
    place.run(chat, row.rowid, date);
  }
  db.close();
  const result = await invoke(home, "imessage_search", { text: "photos", chat: "other@example.com", from: "5305550123", limit: 1, days: 36500 }, undefined, `
    const { Database } = await import("bun:sqlite");
    const query = Database.prototype.query;
    let candidates = 0;
    const count = row => { if (row && "chat" in row && "body" in row) candidates++; return row; };
    Database.prototype.query = function(...args) {
      const statement = query.apply(this, args);
      const { all, iterate } = statement;
      statement.all = function(...bindings) { return all.apply(this, bindings).map(count); };
      statement.iterate = function*(...bindings) { for (const row of iterate.apply(this, bindings)) yield count(row); };
      return statement;
    };
    process.on("exit", () => console.error("Candidates delivered by SQLite:", candidates));
  `);
  expect(result).toMatchObject({ status: 0, value: [{ text: "wanted photos" }] });
  expect(result.error).toBe("Candidates delivered by SQLite: 2");
});
