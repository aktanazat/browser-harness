import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findCode } from "./imessage.ts";

// imessage_wait_code types whatever findCode returns into a sign-in form, so
// a wrong number is worse than none.

test("finds the code in common sign-in texts", () => {
  expect(findCode("Your Apple Account code is: 482913. Don't share it with anyone.")).toBe("482913");
  expect(findCode("G-551203 is your Google verification code.")).toBe("551203");
  expect(findCode("Chase: your one-time code is 123-456. We will never call to ask for it.")).toBe("123456");
});

test("keeps a code separate from an earlier amount or date", () => {
  expect(findCode("On Sep 25 2026 your verification code is 4829")).toBe("4829");
  expect(findCode("Payment of 2500 pending. Your login code: 771204")).toBe("771204");
});

test("ignores numbers in texts that are not sign-in codes", () => {
  expect(findCode("Your order #58213 has shipped and is confirmed")).toBeNull();
  expect(findCode("Verification for order #58213 failed, reply HELP")).toBeNull();
  expect(findCode("Your order 58213 has shipped")).toBeNull();
  expect(findCode("Lunch at 1230?")).toBeNull();
  expect(findCode("Use code SAVE20 to get $15 off")).toBeNull();
  expect(findCode("A login attempt at 10:45 was blocked")).toBeNull();
});

test("refuses two candidates in code prose, regardless of which is closer", () => {
  expect(findCode("Your verification code is 123456 or 234567.")).toBeNull();
  expect(findCode("123456 or 234567 is your verification code.")).toBeNull();
  expect(findCode("Your code is 123456. Again, your code is 123456.")).toBe("123456");
});

test("separate address books keep duplicate names and resolve their own phone numbers and email addresses", () => {
  const home = mkdtempSync(join(tmpdir(), "bh-contacts-"));
  const fixture = (parts: string[], setup: (db: Database) => void) => {
    const path = join(home, "Library", ...parts);
    mkdirSync(dirname(path), { recursive: true });
    using db = new Database(path);
    setup(db);
  };
  try {
    const book = ["Application Support", "AddressBook"];
    for (const [source, phones, email] of [
      [[], ["+1 (202) 555-0101", "+1 (202) 555-0102"], "Alex.ONE@example.test"],
      [["Sources", "fixture"], ["+1 (202) 555-0103"], "Alex.TWO@example.test"],
    ] as const) {
      fixture([...book, ...source, "AddressBook-v22.abcddb"], (db) => {
        db.exec(`
          CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZFIRSTNAME, ZMIDDLENAME, ZLASTNAME, ZNICKNAME, ZORGANIZATION);
          CREATE TABLE ZABCDPHONENUMBER (ZOWNER, ZFULLNUMBER);
          CREATE TABLE ZABCDEMAILADDRESS (ZOWNER, ZADDRESS);
          INSERT INTO ZABCDRECORD VALUES (1, 'Alex', NULL, 'Fixture', NULL, NULL);
        `);
        for (const phone of phones) db.run("INSERT INTO ZABCDPHONENUMBER VALUES (1, ?)", [phone]);
        db.run("INSERT INTO ZABCDEMAILADDRESS VALUES (1, ?)", [email]);
      });
    }
    fixture(["Messages", "chat.db"], (db) => db.exec(`
      CREATE TABLE chat (guid, chat_identifier, display_name, service_name, style);
      CREATE TABLE handle (id);
      CREATE TABLE chat_handle_join (chat_id, handle_id);
      CREATE TABLE chat_message_join (chat_id, message_id, message_date);
      CREATE TABLE message (date, text, attributedBody, is_from_me, is_read, item_type, error);
      INSERT INTO chat VALUES ('phone', '+12025550103', NULL, 'iMessage', 45),
        ('email', 'alex.one@EXAMPLE.test', NULL, 'iMessage', 45);
      INSERT INTO handle VALUES ('+12025550103'), ('alex.one@EXAMPLE.test');
      INSERT INTO chat_handle_join VALUES (1, 1), (2, 2);
      INSERT INTO message VALUES (2, 'Phone fixture', NULL, 0, 1, 0, 0), (1, 'Email fixture', NULL, 0, 1, 0, 0);
      INSERT INTO chat_message_join VALUES (1, 1, 2), (2, 2, 1);
    `));
    const child = Bun.spawnSync({
      cmd: [process.execPath, "-e", `import { contacts, chats } from ${JSON.stringify(import.meta.resolve("./imessage.ts"))};
        const results = contacts({ name: "alex fixture" });
        const labels = chats().map(({ chat, participants }) => [chat, participants]);
        console.log(JSON.stringify({ results, labels }));`],
      env: { ...process.env, HOME: home },
    });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(JSON.parse(child.stdout.toString())).toEqual({
      results: [
        { name: "Alex Fixture", phones: ["+1 (202) 555-0101", "+1 (202) 555-0102"], emails: ["Alex.ONE@example.test"] },
        { name: "Alex Fixture", phones: ["+1 (202) 555-0103"], emails: ["Alex.TWO@example.test"] },
      ],
      labels: [["phone", ["Alex Fixture"]], ["email", ["Alex Fixture"]]],
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("history resolves a chat by contact name across shadowed address books and middle names", () => {
  const home = mkdtempSync(join(tmpdir(), "bh-imsg-lookup-"));
  const fixture = (parts: string[], setup: (db: Database) => void) => {
    const path = join(home, "Library", ...parts);
    mkdirSync(dirname(path), { recursive: true });
    using db = new Database(path);
    setup(db);
  };
  try {
    const book = ["Application Support", "AddressBook"];
    // First card holds middle name; second source shadows the phone handle with an unrelated display label.
    fixture([...book, "AddressBook-v22.abcddb"], (db) => {
      db.exec(`
        CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZFIRSTNAME, ZMIDDLENAME, ZLASTNAME, ZNICKNAME, ZORGANIZATION);
        CREATE TABLE ZABCDPHONENUMBER (ZOWNER, ZFULLNUMBER);
        CREATE TABLE ZABCDEMAILADDRESS (ZOWNER, ZADDRESS);
        INSERT INTO ZABCDRECORD VALUES (1, 'Davis', 'Michael', 'Rens', NULL, NULL);
        INSERT INTO ZABCDPHONENUMBER VALUES (1, '+1 (650) 555-0199');
      `);
    });
    fixture([...book, "Sources", "shadow", "AddressBook-v22.abcddb"], (db) => {
      db.exec(`
        CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZFIRSTNAME, ZMIDDLENAME, ZLASTNAME, ZNICKNAME, ZORGANIZATION);
        CREATE TABLE ZABCDPHONENUMBER (ZOWNER, ZFULLNUMBER);
        CREATE TABLE ZABCDEMAILADDRESS (ZOWNER, ZADDRESS);
        INSERT INTO ZABCDRECORD VALUES (1, 'Spam', NULL, 'Alias', NULL, NULL);
        INSERT INTO ZABCDPHONENUMBER VALUES (1, '+1 (650) 555-0199');
      `);
    });
    fixture(["Messages", "chat.db"], (db) => db.exec(`
      CREATE TABLE chat (guid, chat_identifier, display_name, service_name, style);
      CREATE TABLE handle (id);
      CREATE TABLE chat_handle_join (chat_id, handle_id);
      CREATE TABLE chat_message_join (chat_id, message_id, message_date);
      CREATE TABLE message (guid, date, text, attributedBody, is_from_me, is_read, item_type, error, cache_has_attachments, handle_id, associated_message_type, associated_message_guid);
      CREATE TABLE attachment (guid, transfer_name, mime_type, total_bytes, filename, transfer_state, hide_attachment);
      CREATE TABLE message_attachment_join (message_id, attachment_id);
      INSERT INTO chat VALUES ('iMessage;-;+16505550199', '+16505550199', NULL, 'iMessage', 45);
      INSERT INTO handle VALUES ('+16505550199');
      INSERT INTO chat_handle_join VALUES (1, 1);
      INSERT INTO message VALUES ('m1', 1000000000, 'Hey Davis', NULL, 0, 1, 0, 0, 0, 1, 0, NULL);
      INSERT INTO chat_message_join VALUES (1, 1, 1000000000);
    `));
    const child = Bun.spawnSync({
      cmd: [process.execPath, "-e", `import { history } from ${JSON.stringify(import.meta.resolve("./imessage.ts"))};
        const found = history({ chat: "Davis Rens" });
        let miss = "";
        try { history({ chat: "Nobody Here" }); } catch (e) { miss = e instanceof Error ? e.message : String(e); }
        console.log(JSON.stringify({ chat: found.chat, texts: found.messages.map((m) => m.text), miss }));`],
      env: { ...process.env, HOME: home },
    });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(JSON.parse(child.stdout.toString())).toEqual({
      chat: "iMessage;-;+16505550199",
      texts: ["Hey Davis"],
      miss: 'no chat matches "Nobody Here"',
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// Until 12-09 chats kept 20, history and search 30 (at most 200), search 90
// days, and a last message or quoted reply 200 characters.
test("without a limit, chats, history and search answer every row over all time, each text whole", () => {
  const home = mkdtempSync(join(tmpdir(), "bh-imsg-whole-"));
  try {
    const book = join(home, "Library", "Application Support", "AddressBook", "AddressBook-v22.abcddb");
    mkdirSync(dirname(book), { recursive: true });
    using contacts = new Database(book);
    contacts.exec(`
      CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZFIRSTNAME, ZMIDDLENAME, ZLASTNAME, ZNICKNAME, ZORGANIZATION);
      CREATE TABLE ZABCDPHONENUMBER (ZOWNER, ZFULLNUMBER);
      CREATE TABLE ZABCDEMAILADDRESS (ZOWNER, ZADDRESS);
    `);
    const path = join(home, "Library", "Messages", "chat.db");
    mkdirSync(dirname(path), { recursive: true });
    using db = new Database(path);
    db.exec(`
      CREATE TABLE chat (guid, chat_identifier, display_name, service_name, style);
      CREATE TABLE handle (id);
      CREATE TABLE chat_handle_join (chat_id, handle_id);
      CREATE TABLE chat_message_join (chat_id, message_id, message_date);
      CREATE TABLE message (guid, date, text, attributedBody, is_from_me, is_read, item_type, error, cache_has_attachments, handle_id, associated_message_type, associated_message_guid);
      CREATE TABLE attachment (guid, transfer_name, mime_type, total_bytes, filename, transfer_state, hide_attachment);
      CREATE TABLE message_attachment_join (message_id, attachment_id);
      INSERT INTO chat VALUES ('iMessage;-;+16505550199', '+16505550199', NULL, 'iMessage', 45);
      INSERT INTO handle VALUES ('+16505550199');
      INSERT INTO chat_handle_join VALUES (1, 1);
    `);
    const appleNs = (ms: number) => (ms - 978_307_200_000) * 1e6;
    const long = `${"L".repeat(300)} msg last`;
    const insert = db.prepare("INSERT INTO message VALUES (?, ?, ?, NULL, 0, 1, 0, 0, 0, 1, 0, NULL)");
    const join_ = db.prepare("INSERT INTO chat_message_join VALUES (1, ?, ?)");
    for (let i = 1; i <= 250; i++) {
      // the first ten are a year old
      const at = appleNs(Date.now() - (i <= 10 ? 400 : 1) * 86_400_000 + i * 1000);
      insert.run(`m${i}`, at, i === 250 ? long : `msg ${i}`);
      join_.run(i, at);
    }
    const child = Bun.spawnSync({
      cmd: [process.execPath, "-e", `import { chats, history, search } from ${JSON.stringify(import.meta.resolve("./imessage.ts"))};
        console.log(JSON.stringify({ last: chats()[0].last.text, history: history({ chat: "+16505550199" }).messages.length, search: search({ text: "msg" }).length }));`],
      env: { ...process.env, HOME: home },
    });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(JSON.parse(child.stdout.toString())).toEqual({ last: long, history: 250, search: 250 });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
