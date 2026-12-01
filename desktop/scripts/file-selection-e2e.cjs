// Build and run from desktop: npm run test:e2e:file-selection
// To rerun an existing build: ./node_modules/.bin/electron scripts/file-selection-e2e.cjs
// WUU_E2E_VISIBLE=true shows the fixture window. WUU_E2E_OUTPUT selects artifacts.
// Pass --side-chat to run the attached conversation journey alone.
// CI may select WUU_FILE_SELECTION_SHARD=1/2 or 2/2; absent runs all variants.
const { requireForeground, visible } = require("./e2e-quiet.cjs");
requireForeground("native keyboard focus and input routing");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { app, BrowserWindow } = require("electron");
const { selectVariants } = require("./file-selection-variants.cjs");

const desktopRoot = path.resolve(__dirname, "..");
const renderer = process.env.WUU_E2E_RENDERER || path.join(desktopRoot, "out/renderer/index.html");
const output = process.env.WUU_E2E_OUTPUT || fs.mkdtempSync(path.join(os.tmpdir(), "wuu-file-selection-e2e-"));
fs.mkdirSync(output, { recursive: true });
app.setPath("userData", path.join(output, "profile"));
process.env.WUU_FILE_SELECTION_E2E_CWD = path.resolve(desktopRoot, "..");
const report = { boundary: "Built Electron renderer; in-memory preload, no Go/provider or real user data", renderer, output, cases: [], screenshots: [], errors: [], layoutObservations: [] };
let win;
let phase = "startup";
app.on("window-all-closed", () => {});
app.whenReady().then(run).then(() => app.quit()).catch(async error => {
  report.errors.push({ phase, message: error.stack || String(error) });
  if (win && !win.isDestroyed()) {
    try {
      await screenshot("failure");
      report.failureDOM = await evaluate(() => ({ text: document.body.innerText, active: document.activeElement ? { tag: document.activeElement.tagName, className: document.activeElement.className } : null,
        inputs: Array.from(document.querySelectorAll("textarea")).map(input => ({ value: input.value, visible: Boolean(input.getBoundingClientRect().width) })),
        tabs: Array.from(document.querySelectorAll("[data-wuu-tab-kind]")).map(tab => ({ kind: tab.dataset.wuuTabKind, active: tab.dataset.wuuActive, text: tab.textContent })),
        surfaces: Array.from(document.querySelectorAll(".workspace-file-resource, .workspace-side-thread-content, .workspace-document-composer")).map(surface => ({ className: surface.className, hidden: surface.hidden, width: surface.getBoundingClientRect().width, height: surface.getBoundingClientRect().height })) }));
      report.failureFixture = await snapshot();
    } catch { /* A crashed renderer cannot provide diagnostics. */ }
  }
  writeReport();
  console.error(`File selection E2E failed at ${phase}:`, error);
  console.error(`Artifacts: ${output}`);
  app.exit(1);
});

async function run() {
  console.log(`File selection E2E artifacts: ${output}`);
  assert.ok(fs.existsSync(renderer), "Renderer missing. Run npm run test:e2e:file-selection from desktop.");
  report.sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: desktopRoot, encoding: "utf8" }).trim();
  report.rendererEntrySHA256 = createHash("sha256").update(fs.readFileSync(renderer)).digest("hex");
  report.electronSHA256 = createHash("sha256").update(fs.readFileSync(process.execPath)).digest("hex");
  // Pairwise visual coverage, with every action repeated on all three formats.
  const sideChatOnly = process.argv.includes("--side-chat");
  const variants = sideChatOnly ? selectVariants().filter(row => row.name === "light-default-wide") : selectVariants(process.env.WUU_FILE_SELECTION_SHARD);
  for (const variant of variants) {
    phase = `${variant.name}: startup`;
    win = new BrowserWindow({
      width: variant.width, height: variant.height, show: visible,
      webPreferences: { preload: path.join(__dirname, "file-selection-e2e-preload.cjs"),
        contextIsolation: true, nodeIntegration: false, sandbox: false, backgroundThrottling: false,
        partition: `selection-${variant.name}-${Date.now()}` },
    });
    win.setContentSize(variant.width, variant.height);
    win.webContents.debugger.attach("1.3");
    win.webContents.on("render-process-gone", (_event, details) => {
      report.errors.push({ phase, message: `Renderer exited: ${details.reason}` });
    });
    // Fail closed on network access. The fixture must never reach a provider.
    win.webContents.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, (details, callback) => {
      report.errors.push({ phase, message: `Unexpected network request: ${details.url}` });
      callback({ cancel: true });
    });
    await win.loadFile(renderer);
    await waitFor(() => Boolean(document.querySelector(".sidebar-session-row:not([data-draft-id]) .thread-row-main")), "fixture session in navigation");
    await click(".sidebar-session-row:not([data-draft-id]) .thread-row-main");
    await waitFor(() => Boolean(document.querySelector(".conversation-pane .turn")), "active fixture session");
    await evaluate(({ theme, size }) => {
      document.documentElement.dataset.theme = theme;
      document.documentElement.style.setProperty("--conversation-message-font-size", `${size}px`);
      document.documentElement.style.setProperty("--ui-font-size", `${size}px`);
      window.dispatchEvent(new Event("wuu-content-size-change"));
    }, variant);
    if (sideChatOnly) {
      await verifySideChatTabs(variant);
      win.destroy();
      win = undefined;
      continue;
    }
    await openFiles();
    for (const file of ["selection-guide.md", "selection-code.ts", "selection-notes.txt"]) {
      const label = `${variant.name}-${path.extname(file).slice(1)}`;
      console.log(`RUN ${label}`);
      phase = `${label}: open file`;
      await openFile(file);
      const initial = await snapshot();
      const text = initial.files[file];
      const quote = file.endsWith(".md") ? "Select this Markdown passage for review." : text;
      const draft = `Keep this independent draft (${label}).`;
      await fill("[data-main-conversation-composer] textarea", draft);

      phase = `${label}: side-chat selection`;
      await selectFile(file, quote);
      await clickButton(".file-selection-action-menu", "Ask in side chat");
      await waitFor(() => Boolean(document.querySelector(".side-thread-panel .composer-file-selection-card .composer-document-card-main")), "side selection chip");
      await visibleGeometry(".side-thread-panel .composer-file-selection-card .composer-document-card-main");
      await screenshot(`${label}-side-chip`);
      const sideLayout = await evaluate(() => {
        const main = document.querySelector(".conversation-pane > .scroll-region");
        const side = document.querySelector(".side-thread-panel");
        return { main: main.getBoundingClientRect().toJSON(), side: side.getBoundingClientRect().toJSON(),
          mainInert: Boolean(main.closest("[inert]")), viewportWidth: innerWidth,
          globalized: document.querySelector(".app-shell").classList.contains("right-panel-globalized"),
          sideInWorkspace: Boolean(side.closest(".workspace-right-panel")) };
      });
      report.layoutObservations.push({ label, sideLayout });
      assert.equal(sideLayout.sideInWorkspace, true, "Side chat belongs to the workspace sidebar");
      assert.equal(sideLayout.mainInert, sideLayout.globalized, "Only the expanded workspace covers the main conversation");
      if (!sideLayout.globalized) {
        assert.ok(sideLayout.main.right <= sideLayout.side.left + 1, "Main and side chat must not overlap");
        assert.ok(sideLayout.viewportWidth < 760 || sideLayout.main.width >= 352 - 1,
          `Side chat must preserve the established main-column minimum: ${JSON.stringify(sideLayout)}`);
      }
      await click(".side-thread-panel .composer-file-selection-card .composer-document-card-main");
      await waitFor(expected => document.querySelector(".composer-file-selection-card-popover .composer-response-selection-quote")?.textContent === expected, "side selection details", quote);
      await visibleGeometry(".composer-file-selection-card-popover");
      await checkAnnotationPanel(`${label}-side-selection-details`, ".side-thread-panel .composer-file-selection-card .composer-document-card-main");
      await screenshot(`${label}-side-selection-details`);
      if (label === "light-default-wide-md") {
        await press("Escape");
        await evaluate(() => {
          const input = document.querySelector(".side-thread-panel .composer textarea");
          input.focus();
          const clipboardData = new DataTransfer();
          clipboardData.setData("text/plain", Array.from({ length: 20 }, (_, index) => `Side paste line ${index + 1}`).join("\n"));
          input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
        });
        await waitFor(() => Boolean(document.querySelector(".side-thread-panel .composer-collapsed-prompt-card")),
          "side long paste folds beside selection");
        const attachmentLayout = await evaluate(() => {
          const trays = [...document.querySelectorAll(".side-thread-panel .composer-attachment-tray")];
          return { trays: trays.length, cards: trays[0]?.querySelectorAll(".composer-attachment-card").length,
            followedByComposer: trays[0]?.nextElementSibling?.classList.contains("composer-frame") };
        });
        assert.deepEqual(attachmentLayout, { trays: 1, cards: 2, followedByComposer: true },
          "Side selection and long paste must share the baseline attachment tray above the composer");
        await screenshot(`${label}-side-selection-and-paste`);
        await click(".side-thread-panel .composer-collapsed-prompt-card .composer-attachment-card-remove");
        await waitFor(() => !document.querySelector(".side-thread-panel .composer-collapsed-prompt-card"), "remove only side paste");
        await click(".side-thread-panel .composer-file-selection-card .composer-document-card-main");
        await waitFor(expected => document.querySelector(".composer-file-selection-card-popover .composer-response-selection-quote")?.textContent === expected,
          "side selection survives paste removal", quote);
      }
      await click(".composer-file-selection-card-popover .composer-response-selection-remove");
      await waitFor(() => !document.querySelector(".side-thread-panel .composer-file-selection-card .composer-document-card-main"), "side selection removed");
      await click('[data-wuu-tab-kind="side-chat"] .workspace-tool-tab-close');
      await waitFor(() => Boolean(document.querySelector('.workspace-file-resource.active .file-selection-surface')) &&
        Boolean(document.querySelector('.workspace-document-composer [data-main-conversation-composer]')),
        "closing side chat returns to its source document");
      assert.equal(await evaluate(composerValue), draft, "Side selection must preserve the main draft");
      assert.equal((await snapshot()).submissions.length, initial.submissions.length, "Opening a side selection must not submit a main turn");

      phase = `${label}: quote`;
      await selectFile(file, quote);
      await screenshot(`${label}-toolbar`);
      await checkFilePlacement(`${label}-toolbar`);
      await clickButton(".file-selection-action-menu", "Quote");
      await clickButton(".file-selection-action-menu", "Add quote");
      await waitFor(() => Boolean(document.querySelector("[data-main-conversation-composer] .composer-file-selection-card .composer-document-card-main")), "selected text tag");
      assert.equal(await evaluate(composerValue), draft, "Selected text must remain folded instead of expanding into the draft");
      assert.equal(await evaluate(() => Boolean(document.querySelector(".file-selection-comments"))), false, "A quote must not create a document comment");
      await frame();
      await visibleGeometry("[data-main-conversation-composer] .composer-file-selection-card .composer-document-card-main");
      await click("[data-main-conversation-composer] .composer-file-selection-card .composer-document-card-main");
      await waitFor(expected => document.querySelector(".composer-response-selection-quote")?.textContent === expected, "opened original text", quote);
      await visibleGeometry(".composer-file-selection-card-popover");
      await fill(".composer-response-selection-comment", "Add a comment to the existing quote.");
      await waitFor(() => document.querySelector(".file-selection-comments .file-selection-comment > p")?.textContent === "Add a comment to the existing quote.",
        "existing quote accepts a comment");
      await fill(".composer-response-selection-comment", "");
      await waitFor(() => !document.querySelector(".file-selection-comments"), "clearing the comment keeps the plain quote");
      await screenshot(`${label}-quote-tag`);
      await press("Escape");
      await click("[data-main-conversation-composer] .composer-file-selection-card .composer-document-card-main");
      await click(".composer-response-selection-remove");
      await waitFor(() => !document.querySelector("[data-main-conversation-composer] .composer-file-selection-card .composer-document-card-main"), "quote removed");
      assert.equal(await evaluate(composerValue), draft, "Removing a quote must preserve typed text");
      await selectFile(file, quote);
      await clickButton(".file-selection-action-menu", "Quote");
      await clickButton(".file-selection-action-menu", "Add quote");
      assert.equal((await snapshot()).submissions.length, initial.submissions.length, "Adding a quote must not submit a turn");
      await click("[data-main-conversation-composer] .composer-send-button");
      await waitFor(count => window.selectionE2E.snapshot().submissions.length === count, "quoted text submission", initial.submissions.length + 1);
      const quoted = (await snapshot()).submissions.at(-1);
      assert.equal(quoted.contentParts?.[0]?.intent, "quote", "Selected text must be a distinct quote attachment");
      assert.equal(quoted.contentParts[0].source.quote, quote, "The hidden quote must preserve the exact original text");
      assert.equal(quoted.contentParts[1].text, draft, "The typed draft must be preserved alongside the quote");
      assert.equal(quoted.prompt, quoted.contentParts.map(part => part.text).join("").trim(), "The canonical submission must include the folded quote and draft");
      await evaluate(() => window.selectionE2E.complete());
      await waitFor(() => composerValue() === "", "quoted draft sent");
      await fill("[data-main-conversation-composer] textarea", draft);

      phase = `${label}: comment`;
      await selectFile(file, quote);
      await clickButton(".file-selection-action-menu", "Quote");
      let comment = `Explain this selection (${label}).`;
      await fill(".file-selection-action-menu textarea", comment);
      await screenshot(`${label}-comment-form`);
      await checkFilePlacement(`${label}-comment-form`);
      await clickButton(".file-selection-action-menu", "Add quote");
      await waitFor(() => Boolean(document.querySelector("[data-main-conversation-composer] .composer-file-selection-card .composer-document-card-main")), "comment chip");
      assert.equal(await evaluate(composerValue), draft, "Comment attachment must not replace the visible draft");
      phase = `${label}: document comment visibility`;
      const commentLayout = await evaluate(() => {
        const aside = document.querySelector(".workspace-file-resource.active .file-selection-comments");
        if (!aside) return null;
        return Array.from(aside.querySelectorAll("button, .file-selection-comment > p, blockquote")).map(element => {
          const rect = element.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
          return { label: element.textContent, bounds: rect.toJSON(), reachable: element.contains(hit),
            inViewport: rect.width > 0 && rect.height > 0 && rect.x >= 0 && rect.y >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
            coveringElement: hit?.className };
        });
      });
      report.layoutObservations.push({ label, comments: commentLayout });
      assert.ok(commentLayout?.length >= 5, "Saved document comment must expose quote, text, and Locate/Edit/Remove controls");
      for (const target of commentLayout) assert.ok(target.inViewport && target.reachable,
        `Document comment content must be visible and hit-testable: ${JSON.stringify(target)}`);
      await screenshot(`${label}-document-comment`);
      phase = `${label}: saved comment edit dismissal`;
      await clickButton(".file-selection-comments", "Edit comment");
      await waitFor(expected => document.querySelector(".file-selection-action-menu textarea")?.value === expected, "saved comment editor", comment);
      await fill(".file-selection-action-menu textarea", `Discard this unsaved comment edit (${label}).`);
      await screenshot(`${label}-saved-comment-editor`);
      await press("Escape");
      await waitFor(() => !document.querySelector(".file-selection-action-menu textarea"), "saved comment editor dismissed");
      assert.equal(await evaluate(() => document.activeElement?.classList.contains("selection-action-comment-toggle")), true, "Escape returns focus to the comment toggle");
      assert.equal(await evaluate(() => document.querySelector(".file-selection-comments .file-selection-comment > p")?.textContent), comment, "Escape must preserve the saved comment");
      await screenshot(`${label}-saved-comment-escape-focus`);
      await press("Escape");
      await click("[data-main-conversation-composer] .composer-file-selection-card .composer-document-card-main");
      await waitFor(expected => document.querySelector(".composer-file-selection-card-popover .composer-response-selection-comment")?.value === expected, "comment chip details", comment);
      assert.equal(await evaluate(() => document.querySelector(".composer-file-selection-card-popover .composer-response-selection-quote")?.textContent), quote);
      await checkAnnotationPanel(`${label}-comment-chip`, "[data-main-conversation-composer] .composer-file-selection-card .composer-document-card-main");
      await screenshot(`${label}-comment-chip`);
      phase = `${label}: live comment chip editor`;
      comment = `Explain this selection (${label}). Keep the quoted source intact while reviewing a longer comment, including repeated words and punctuation. 第二行 😀\nAlso check how this wraps in a narrow window.\n${"中文注释需要完整保留。".repeat(12)}\n${"unbroken_annotation_".repeat(24)}`;
      await fill(".composer-response-selection-comment", comment);
      await checkAnnotationPanel(`${label}-comment-chip-editor`, "[data-main-conversation-composer] .composer-file-selection-card .composer-document-card-main");
      await screenshot(`${label}-comment-chip-editor`);
      await press("Escape");
      await waitFor(() => !document.querySelector(".composer-file-selection-card-popover"), "chip editor dismissed");
      assert.equal(await evaluate(() => document.activeElement?.matches(".composer-file-selection-card .composer-document-card-main")), true, "Escape restores chip focus");
      assert.equal(await evaluate(() => document.querySelector(".file-selection-comments .file-selection-comment > p")?.textContent), comment, "Live comment edits survive Escape");
      await screenshot(`${label}-comment-chip-escape-focus`);
      await click("[data-main-conversation-composer] .composer-file-selection-card .composer-document-card-main");
      await waitFor(expected => document.querySelector(".composer-response-selection-comment")?.value === expected,
        "reopened annotation retains complete long comment", comment);
      await checkAnnotationPanel(`${label}-comment-chip-reopened`, "[data-main-conversation-composer] .composer-file-selection-card .composer-document-card-main");
      await click("[data-main-conversation-composer] textarea");
      await waitFor(() => !document.querySelector(".composer-file-selection-card-popover"), "outside click dismisses annotation editor");
      assert.equal(await evaluate(composerValue), draft, "Dismissing an annotation must retain the independent composer draft");

      phase = `${label}: inline edit preserving draft and comment`;
      await selectFile(file, quote);
      await clickButton(".file-selection-action-menu", "Edit");
      const instruction = `Replace the selected content (${label}).`;
      await fill(".file-selection-popup textarea", instruction);
      await screenshot(`${label}-edit-form`);
      await checkFilePlacement(`${label}-edit-form`);
      await clickButton(".file-selection-popup", "Send edit request");
      await waitFor(count => window.selectionE2E.snapshot().submissions.length === count, "edit submission", initial.submissions.length + 2);
      const edit = (await snapshot()).submissions.at(-1);
      assert.equal(edit.contentParts?.length, 1, "Inline edit must submit only its own attachment");
      verifySource(edit.contentParts[0], file, text, quote, "edit", instruction);
      assert.equal(edit.activeDocument?.path, file, "Inline edit should target the selected document");
      assert.ok(!edit.prompt.includes(draft), "Inline edit must not consume the unrelated draft");
      assert.equal(await evaluate(composerValue), draft);
      assert.ok(await evaluate(() => Boolean(document.querySelector("[data-main-conversation-composer] .composer-file-selection-card .composer-document-card-main"))), "Pending comment must survive inline edit");

      phase = `${label}: completion refresh`;
      const updated = text.replace(file.endsWith(".md") ? quote : text.split("\n")[0], "Updated selection after completion.");
      const beforeReads = (await snapshot()).reads.length;
      await evaluate(changes => window.selectionE2E.complete(changes), { [file]: updated });
      await waitFor(({ count, file, updated }) => {
        const state = window.selectionE2E.snapshot();
        return state.reads.slice(count).some(read => read.path === file && read.text === updated);
      }, "file re-read after completion", { count: beforeReads, file, updated });
      await waitFor(() => document.querySelector(".workspace-file-resource.active .file-selection-content")?.textContent.replace(/\u00a0/g, " ").includes("Updated selection after completion."), "updated file rendered");
      assert.equal(await evaluate(composerValue), draft, "Completion refresh must preserve the draft");
      await screenshot(`${label}-refreshed`);

      phase = `${label}: send pending comment`;
      await waitFor(() => {
        const button = document.querySelector("[data-main-conversation-composer] .composer-send-button");
        return button && !button.disabled;
      }, "composer ready after completion");
      await click("[data-main-conversation-composer] .composer-send-button");
      await waitFor(count => window.selectionE2E.snapshot().submissions.length === count, "comment submission", initial.submissions.length + 3);
      const sent = (await snapshot()).submissions.at(-1);
      const parts = sent.contentParts?.filter(part => part.type === "file_selection") ?? [];
      assert.equal(parts.length, 1, "Comment must be sent as one structured attachment");
      verifySource(parts[0], file, text, quote, "comment", comment);
      assert.ok(sent.prompt.includes(draft), "Normal send must include the main draft");
      await evaluate(() => window.selectionE2E.complete());
      await waitFor(() => composerValue() === "" && !document.querySelector("[data-main-conversation-composer] .composer-file-selection-card .composer-document-card-main"), "sent composer cleared");
      report.cases.push({ variant, file, quote, quoted, edit, sent, checks: ["side-selection-chip", "saved-comment-edit-dismissal", "live-comment-edit-and-focus", "toolbar", "quote-payload", "document-comment-hit-tests", "comment-chip", "inline-edit-preserves-draft-and-comment", "completion-refresh", "comment-payload"] });
      writeReport();
      console.log(`PASS ${label}`);
    }
    await verifyTextAttachments(variant);
    if (variant.name === "light-default-wide") await verifySideChatTabs(variant);

    phase = `${variant.name}: wrapped middle-of-file selection`;
    await openFile("selection-wrapped.ts");
    await click(".workspace-file-resource.active .monaco-editor .view-line");
    await press("Home", [process.platform === "darwin" ? "meta" : "control"]);
    for (let line = 0; line < 18; line++) await press("Down");
    await press("Home");
    await press("Down", ["shift"]);
    await press("Down", ["shift"]);
    await press("End", ["shift"]);
    await waitFor(() => Boolean(document.querySelector(".file-selection-action-menu")), "wrapped selection toolbar");
    const wrapped = await checkFilePlacement(`${variant.name}-wrapped-toolbar`);
    assert.ok(new Set(wrapped.sourceRects.map(rect => Math.round(rect.top))).size >= 2, "Wrapped fixture must select multiple painted rows");
    await screenshot(`${variant.name}-wrapped-toolbar`);
    await clickButton(".file-selection-action-menu", "Quote");
    const wrappedComment = "Review this wrapped code without covering the source. 第二行 😀";
    await fill(".file-selection-action-menu textarea", wrappedComment);
    await checkFilePlacement(`${variant.name}-wrapped-comment`);
    await screenshot(`${variant.name}-wrapped-comment`);
    await visibleGeometry(".workspace-file-resource.active .monaco-editor");
    // The comment popup can cover the midpoint in a narrow panel. Wheel over
    // an exposed part of the editor, as a reader would, without dismissing it.
    const wheelPoint = await evaluate(() => {
      const editor = document.querySelector('.workspace-file-resource.active .monaco-editor');
      const rect = editor.getBoundingClientRect();
      for (const yFraction of [0.5, 0.25, 0.75, 0.1]) {
        for (const xFraction of [0.9, 0.5, 0.1]) {
          const point = { x: Math.round(rect.x + rect.width * xFraction), y: Math.round(rect.y + rect.height * yFraction) };
          if (document.elementFromPoint(point.x, point.y)?.closest('.monaco-editor') === editor) return point;
        }
      }
      return null;
    });
    assert.ok(wheelPoint, "Native wheel target must hit an exposed part of the editor");
    win.focus();
    await win.webContents.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", ...wheelPoint });
    await win.webContents.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseWheel", ...wheelPoint, deltaY: 60, deltaX: 0 });
    await waitFor(top => {
      const rows = [...document.querySelectorAll(".workspace-file-resource.active .monaco-editor .selected-text")].map(node => node.getBoundingClientRect()).filter(rect => rect.width && rect.height);
      return rows.length > 0 && Math.abs(Math.min(...rows.map(rect => rect.top)) - top) > 1;
    }, "native wheel moves the wrapped source", wrapped.source.top);
    await frame();
    const scrolled = await checkFilePlacement(`${variant.name}-wrapped-scroll`);
    assert.ok(Math.abs(scrolled.source.top - wrapped.source.top) > 1, "Wrapped scroll scenario must move the source");
    assert.equal(await evaluate(() => document.querySelector(".file-selection-action-menu textarea")?.value), wrappedComment, "Scrolling must preserve the comment");
    await screenshot(`${variant.name}-wrapped-scroll`);
    report.cases.push({ variant, file: "selection-wrapped.ts", checks: ["mid-file-wrapped-source-placement", "popup-clearance", "scroll-reanchor"] });
    await verifyMixedSentSelections(variant);
    writeReport();
    win.destroy();
    win = undefined;
  }
  assert.deepEqual(report.errors, [], "Unexpected runtime or network errors");
  report.completed = true;
  writeReport();
  const summary = sideChatOnly ? "side chat" : `${report.cases.length} file selection cases`;
  console.log(`PASS ${summary}. Report and screenshots: ${output}`);
}

async function verifyMixedSentSelections(variant) {
  phase = `${variant.name}: mixed PDF and text history`;
  await press("Escape");
  await press("Escape");
  if (await evaluate(() => document.querySelector('.workspace-right-panel')?.getAttribute('aria-hidden') === 'false')) {
    await click('button[aria-label="Close right sidebar"]');
  }
  const previous = await snapshot();
  const original = previous.submissions.flatMap(item => item.contentParts || [])
    .find(part => part.type === "file_selection" && part.intent === "quote");
  assert.ok(original);
  const pdfSource = { workspace: original.source.workspace, path: "mixed-fixture.pdf",
    start_line: 0, start_column: 0, end_line: 0, end_column: 0,
    quote: "PDF text must keep its page provenance.", revision: "fixture-pdf-revision",
    pdf: { start_page: 1, end_page: 1 } };
  const parts = [
    { ...original, id: "mixed-pdf-quote", source: pdfSource },
    { ...original, id: "mixed-text-quote" },
    { ...original, id: "mixed-pdf-comment", intent: "comment", source: pdfSource, comment: "PDF comment remains separate." },
    { ...original, id: "mixed-text-comment", intent: "comment", comment: "Text comment remains separate." },
  ];
  // The existing in-memory bridge seeds history for this renderer-only routing
  // case. The production PDF journey independently verifies real core payloads.
  const turnId = await evaluate(async parts => {
    const { thread } = window.selectionE2E.snapshot();
    const { turn } = await window.wuu.startTurn(thread.id, "Mixed references", [], [], undefined, undefined, parts);
    window.selectionE2E.complete();
    return turn.id;
  }, parts);
  const scope = `[data-user-message-id="${turnId}-user"]`;
  await waitFor(scope => document.querySelector(scope)?.querySelectorAll('.pdf-quote-pill').length === 2
    && document.querySelector(scope)?.querySelectorAll('.file-selection-tag').length === 2,
    "separate PDF and non-PDF sent groups", scope);
  await evaluate(scope => document.querySelector(scope).scrollIntoView({ block: 'center' }), scope);
  assert.deepEqual((await snapshot()).submissions.at(-1).contentParts, parts, "Mixed routing preserves all source metadata and comments");

  await clickButton(scope, "1 selection", ".pdf-quote-pill");
  await waitFor(() => Boolean(document.querySelector('[data-selection-id="mixed-pdf-quote"]')), "PDF quote preview");
  assert.equal(await evaluate(() => document.querySelector('[data-selection-id="mixed-pdf-quote"] blockquote').textContent), pdfSource.quote);
  assert.deepEqual(await evaluate(() => [...document.querySelectorAll('[data-selection-id="mixed-pdf-quote"] .pdf-quote-source-link > span')].map(node => node.textContent)), [pdfSource.path, "p. 1"]);
  await screenshot(`${variant.name}-mixed-pdf-quote`);
  await press("Escape");
  await waitFor(() => !document.querySelector('[data-wuu-component="sent-quote-preview"]'), "PDF quote dismissed");

  await click(`${scope} .file-selection-quote-chip .file-selection-tag`);
  await waitFor(() => Boolean(document.querySelector('.file-selection-quote-panel')), "text quote preview");
  assert.equal(await evaluate(() => document.querySelector('.file-selection-quote-text').textContent), original.source.quote);
  assert.equal(await evaluate(() => document.querySelector('.file-selection-quote-entry .file-selection-location').textContent), `${original.source.path}:${original.source.start_line}`);
  await screenshot(`${variant.name}-mixed-text-quote`);
  await press("Escape");
  await waitFor(() => !document.querySelector('.file-selection-quote-panel'), "text quote dismissed");

  await clickButton(scope, "1 comment", ".pdf-quote-pill");
  await waitFor(() => Boolean(document.querySelector('[data-selection-id="mixed-pdf-comment"]')), "PDF comment preview");
  assert.equal(await evaluate(() => document.querySelector('[data-selection-id="mixed-pdf-comment"] .pdf-quote-comment').textContent), parts[2].comment);
  await click('[data-selection-id="mixed-pdf-comment"] summary');
  assert.equal(await evaluate(() => document.querySelector('[data-selection-id="mixed-pdf-comment"] blockquote').textContent), pdfSource.quote);
  await screenshot(`${variant.name}-mixed-pdf-comment`);
  await press("Escape");
  await waitFor(() => !document.querySelector('[data-wuu-component="sent-quote-preview"]'), "PDF comment dismissed");

  await clickButton(scope, "1 comment", ".file-selection-tag");
  await waitFor(() => Boolean(document.querySelector('.file-selection-panel .file-selection-comment')), "text comment preview");
  assert.equal(await evaluate(() => document.querySelector('.file-selection-panel .file-selection-comment').textContent), parts[3].comment);
  await click('.file-selection-panel .file-selection-original summary');
  assert.equal(await evaluate(() => document.querySelector('.file-selection-panel .file-selection-original pre').textContent), original.source.quote);
  await screenshot(`${variant.name}-mixed-text-comment`);
  await press("Escape");
  report.cases.push({ variant, kind: "mixed-pdf-text-history", parts,
    checks: ["separate-pdf-and-text-groups", "exact-source-metadata", "exact-quotes", "separate-comments"] });
}

async function verifySideChatTabs(variant) {
  phase = `${variant.name}: attached conversations`;
  await openFiles();
  const picker = '[data-wuu-component="workspace-tool-picker"]';
  const side = '.workspace-side-thread-content:not([hidden]) .side-thread-panel';
  const tab = '[data-wuu-tab-kind="side-chat"]';
  const openPicker = async () => {
    await clickButton(".workspace-right-panel", "New page");
    await waitFor(selector => Boolean(document.querySelector(selector)), "workspace tool picker", picker);
  };
  const ask = async (question, stream = false) => {
    await openPicker();
    await clickButton(picker, "New side chat");
    await waitFor(selector => document.activeElement === document.querySelector(`${selector} textarea`), "new side input focus", side);
    if (stream) await evaluate(() => window.selectionE2E.streamNextReply());
    await fill(`${side} textarea`, question);
    await press("Enter");
    if (stream) {
      await waitFor(selector => [...document.querySelectorAll(`${selector} .agent-text`)].some(node => node.textContent === "Side question"), "live side reply before completion", side);
      await evaluate(() => window.selectionE2E.finishStream());
    }
    await waitFor(selector => document.querySelector(selector)?.innerText.includes("Side question answered."), "side turn completion", side);
  };
  const first = "Review the second step in the proposed implementation and explain the alternative.";
  const second = "Compare the two possible defaults for the workspace panel.";
  await ask(first, true);
  await waitFor(selector => Boolean(document.querySelector(`${selector} .side-chat-inherited-toggle`)), "inherited context control", side);
  assert.equal(await evaluate(selector => document.querySelector(selector).innerText.includes("Prior parent answer"), side), false);
  await click(`${side} .side-chat-inherited-toggle`);
  await waitFor(selector => document.querySelector(selector)?.innerText.includes("Prior parent answer"), "inherited context expanded", side);
  await screenshot("side-chat-inherited-context");

  phase = "quote a side reply in its own conversation";
  const mainDraft = "Keep this draft in the main conversation.";
  await fill("[data-main-conversation-composer] textarea", mainDraft);
  phase = "refresh the main catalog while typing beside an open side conversation";
  const beforeRefresh = await snapshot();
  const activeSideId = await evaluate(selector => document.querySelector(selector).dataset.threadId, side);
  await evaluate(selector => {
    const answer = [...document.querySelectorAll(`${selector} .agent-text`)].find(node => node.textContent === "Side question answered.");
    if (!answer) throw new Error("Side answer missing before catalog refresh");
    window.selectionRefreshAnswer = answer;
  }, side);
  const otherWindow = new BrowserWindow({ width: 320, height: 160, show: true });
  try {
    otherWindow.focus();
    await waitFor(() => !document.hasFocus(), "another native window has focus");
    await evaluate(() => window.selectionE2E.publishExternalThread());
    // Focus refresh is throttled for ten seconds after the previous list request.
    await waitFor(() => Date.now() - window.selectionE2E.snapshot().lastListAt >= 10000, "focus refresh is due", undefined, 15000);
    await focusWindow();
    await waitFor(() => [...document.querySelectorAll(".thread-row-main")].some(row => row.textContent.includes("External conversation")), "externally created conversation appears");
  } finally { otherWindow.destroy(); }
  await evaluate(() => window.selectionE2E.finishExternalThread());
  await waitFor(() => [...document.querySelectorAll(".thread-row-main")].some(row => row.textContent.includes("Completed external conversation")), "completion refresh reconciles the external title");
  if (process.argv.includes("--side-chat")) {
    await evaluate(() => window.selectionE2E.renameExternalThread());
    await waitFor(() => [...document.querySelectorAll(".thread-row-main")].some(row => row.textContent.includes("External conversation")), "visible heartbeat reconciles the external title", undefined, 70000);
  }
  await frame();
  assert.equal((await snapshot()).resumes.filter(id => id === activeSideId).length, beforeRefresh.resumes.filter(id => id === activeSideId).length);
  assert.ok(await evaluate(selector => document.querySelector(selector).innerText.includes("Side question answered."), side));
  assert.ok(await evaluate(() => document.activeElement?.matches("[data-main-conversation-composer] textarea")));
  assert.equal(await evaluate(composerValue), mainDraft);
  assert.ok(await evaluate(() => window.selectionRefreshAnswer.isConnected), "side history remained mounted");
  await screenshot("main-focus-after-window-return");

  phase = "return from settings with a side conversation open";
  await evaluate(() => document.querySelector('[data-settings-entry="settings"]').click());
  await waitFor(() => Boolean(document.querySelector(".settings-shell")), "settings covers the workspace");
  await press("Escape");
  await waitFor(() => !document.querySelector(".settings-shell"), "settings closed");
  await frame();
  assert.equal(await evaluate(selector => document.querySelector(selector).contains(document.activeElement), side), false);

  phase = "switch main conversations and return to the retained side tab";
  const parentLabel = await evaluate(() => document.querySelector(".sidebar-session-row.active .thread-row-main").textContent);
  await evaluate(() => [...document.querySelectorAll(".thread-row-main")].find(row => row.textContent.toLowerCase().includes("external conversation")).click());
  await waitFor(() => !document.querySelector('[data-wuu-tab-kind="side-chat"]'), "side tab belongs to the previous parent");
  await evaluate(label => [...document.querySelectorAll(".thread-row-main")].find(row => row.textContent === label).click(), parentLabel);
  await waitFor(selector => Boolean(document.querySelector(selector)), "parent's side tab returns", tab);
  await frame();
  assert.ok(await evaluate(() => !document.activeElement?.closest(".side-thread-panel")));
  await showWorkspacePanel();
  await waitFor(selector => document.querySelector(selector)?.innerText.includes("Side question answered."), "retained side history after navigation", side);
  assert.equal((await snapshot()).resumes.filter(id => id === activeSideId).length, beforeRefresh.resumes.filter(id => id === activeSideId).length);
  assert.equal(await evaluate(composerValue), mainDraft);

  if (process.argv.includes("--side-chat")) {
    phase = "restore an open side chat and its draft after renderer restart";
    const draft = "Unsent side question before restart";
    await fill(`${side} textarea`, draft);
    await evaluate(() => window.selectionE2E.saveSideHistoryForReload());
    await win.loadFile(renderer);
    await waitFor(() => Boolean(document.querySelector(".sidebar-session-row .thread-row-main")), "reloaded sidebar");
    if (!await evaluate(() => document.querySelector(".conversation-pane .turn"))) await click(".sidebar-session-row .thread-row-main");
    await showWorkspacePanel();
    await waitFor(id => window.selectionE2E.snapshot().resumes.includes(id), "restoring the selected side history", activeSideId);
    await click("[data-main-conversation-composer] textarea");
    await evaluate(() => window.selectionE2E.releaseResume());
    await waitFor(({ side, draft }) => document.querySelector(side)?.innerText.includes("Side question answered.")
      && document.querySelector(`${side} textarea`)?.value === draft, "side history and unsent draft restored", { side, draft });
    assert.ok(await evaluate(() => document.activeElement?.matches("[data-main-conversation-composer] textarea")));
    assert.equal((await snapshot()).resumes.filter(id => id === activeSideId).length, 1);
    assert.equal(await evaluate(composerValue), mainDraft);
    await screenshot("side-chat-silent-restore");
  }

  const source = await evaluate(selector => {
    const panel = document.querySelector(selector);
    const article = [...panel.querySelectorAll("article[data-response-item-id]")]
      .find(article => article.querySelector(".agent-text")?.textContent === "Side question answered.");
    const text = article.querySelector(".agent-text p");
    text.scrollIntoView({ block: "center" });
    const range = document.createRange();
    range.selectNodeContents(text);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    return { thread_id: panel.dataset.threadId, turn_id: article.dataset.responseTurnId, item_id: article.dataset.responseItemId };
  }, side);
  await clickButton(".response-selection-toolbar", "Quote");
  await clickButton(".response-selection-toolbar", "Add quote");
  await waitFor(selector => document.querySelector(selector)?.contains(document.activeElement)
    && document.activeElement.matches('[data-wuu-component="composer-input"]')
    && Boolean(document.querySelector(`${selector} .response-selection-list-trigger`)), "quote and focus in the side composer", side);
  assert.equal(await evaluate(composerValue), mainDraft);
  assert.equal(await evaluate(() => Boolean(document.querySelector("[data-main-conversation-composer] .response-selection-list-trigger"))), false);
  await screenshot("side-chat-quote-in-own-composer");
  await click(`${side} .response-selection-list-trigger`);
  await screenshot("side-chat-quote-list");
  await click(".response-selection-list-source");
  await waitFor(source => document.activeElement?.dataset.responseItemId === source.item_id
    && document.activeElement.closest("[data-thread-id]")?.dataset.threadId === source.thread_id, "original side reply focused", source);
  const followUp = "Explain this side reply.";
  await fill(`${side} textarea`, followUp);
  await evaluate(() => {
    const passage = document.querySelector('.conversation-pane [data-response-item-id="selection-welcome"] .agent-text p');
    passage.scrollIntoView({ block: "center" });
    const range = document.createRange();
    range.selectNodeContents(passage);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await clickButton(".response-selection-toolbar", "Ask in side chat");
  await waitFor(({ side, followUp }) => document.activeElement === document.querySelector(`${side} textarea`)
    && document.activeElement.value === followUp && document.querySelector(`${side} .response-selection-list-trigger`)?.textContent.includes("2 quotes"),
    "main quote joins the active side draft and returns focus", { side, followUp });
  assert.equal(await evaluate(selector => document.querySelectorAll(selector).length, tab), 1);
  await screenshot("side-chat-collects-main-and-side-quotes");
  // A file tab temporarily covers the side conversation that owns this draft.
  await openFiles();
  await openFile("selection-guide.md");
  const fileQuote = "formatted words";
  await selectFile("selection-guide.md", fileQuote);
  await clickButton(".file-selection-action-menu", "Ask in side chat");
  await waitFor(({ side, followUp }) => document.activeElement === document.querySelector(`${side} textarea`)
    && document.activeElement.value === followUp && Boolean(document.querySelector(`${side} .composer-file-selection-card`)),
    "file quote added to the same side draft", { side, followUp });
  assert.equal(await evaluate(selector => document.querySelectorAll(selector).length, tab), 1);
  await press("Enter");
  await waitFor(({ source, fileQuote }) => window.selectionE2E.snapshot().submissions.some(send =>
    send.threadId === source.thread_id && send.contentParts?.some(part => part.type === "file_selection" && part.source.quote === fileQuote)
    && send.contentParts.some(part => part.type === "response_selection"
      && part.selection.source.thread_id === window.selectionE2E.snapshot().thread.id && part.selection.source.item_id === "selection-welcome")
    && send.contentParts.some(part => part.type === "response_selection"
      && part.selection.text === "Side question answered." && part.selection.source.thread_id === source.thread_id
      && part.selection.source.item_id === source.item_id && part.selection.source.turn_id === source.turn_id)), "mixed quotes sent with their sources", { source, fileQuote });
  if (await evaluate(() => document.querySelector(".app-shell").classList.contains("right-panel-globalized"))) await press("Escape");

  await ask(second);
  assert.equal(await evaluate(selector => document.querySelectorAll(selector).length, tab), 2);
  await evaluate(() => {
    const expand = [...document.querySelectorAll("button")].find(button => /expand to full panel/i.test(button.getAttribute("aria-label") || ""));
    expand?.click();
  });
  await waitFor(() => document.querySelector(".app-shell")?.classList.contains("right-panel-globalized"), "expanded workspace tabs");
  await screenshot("side-chat-multiple-tabs");
  await press("Escape");
  await click(`${tab}[data-wuu-active="true"] .workspace-tool-tab-close`);
  assert.equal((await snapshot()).sideChats.length, 2, "Closing a tab keeps both conversations");
  await openPicker();
  await waitFor(title => [...document.querySelectorAll(".side-chat-picker-row strong")].some(row => row.textContent === title), "saved side conversation", second);
  await screenshot("side-chat-saved-list");
  await clickButton(`${picker} .side-chat-picker-row`, second);
  await waitFor(selector => document.querySelector(selector)?.innerText.includes("Side question answered."), "saved conversation reopened", side);
  await openPicker();
  await waitFor(title => [...document.querySelectorAll(".side-chat-picker-row strong")].some(row => row.textContent === title), "saved side conversation", second);
  await evaluate(title => {
    const row = [...document.querySelectorAll(".side-chat-picker-row")].find(item => item.querySelector("strong").textContent === title);
    const action = [...row.querySelectorAll("button")].find(button => button.getAttribute("aria-label") === "Move to main conversations");
    action.focus();
    action.click();
  }, second);
  const promotedRow = ".sidebar-session-row:has(.thread-row-fork-icon) .thread-row-main";
  await waitFor(selector => Boolean(document.querySelector(selector)), "promoted side conversation in navigation", promotedRow);
  await click(promotedRow);
  await waitFor(question => {
    const history = document.querySelector(".conversation-pane .scroll-region");
    return history?.innerText.includes(question) && history.innerText.includes("Prior parent answer");
  }, "promoted conversation shows both its own and inherited history", second);
  await click(".sidebar-session-row:not(:has(.thread-row-fork-icon)) .thread-row-main");
  assert.equal((await snapshot()).sideChats.filter(row => row.placement === "side").length, 1);
  report.sideChatChecks = { variant, checks: ["window-focus-catalog-refresh", "completion-catalog-refresh", ...(process.argv.includes("--side-chat") ? ["visible-heartbeat", "silent-restart-recovery"] : []), "no-side-resume", "main-draft-and-focus", "settings-round-trip", "parent-round-trip", "side-stream-before-completion", "independent-side-tabs", "quote-side-reply-and-send", "append-main-quote-to-active-side-draft", "append-file-quote-to-last-side-draft", "collapsed-inherited-context", "close-and-reopen", "promote-to-main"] };
  writeReport();
}

async function verifyTextAttachments(variant) {
  phase = variant.name + ": text attachments";
  const question = "Explain these logs and keep the original text intact.";
  const text = "  长日志 😀\r\n" + Array.from({ length: 48 }, (_, index) => "Log " + (index + 1) + ": " + "unbroken_payload_".repeat(12)).join("\r\n") + "\r\n\t\n";
  const second = Array.from({ length: 24 }, (_, index) => "Second log " + (index + 1)).join("\n");
  const pastePayload = payload => evaluate(payload => {
    const input = document.querySelector("[data-main-conversation-composer] textarea");
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", payload);
    input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
  }, payload);
  await fill("[data-main-conversation-composer] textarea", question);
  for (const payload of [text, second]) await pastePayload(payload);
  await waitFor(() => document.querySelectorAll("[data-main-conversation-composer] .composer-collapsed-prompt-card").length === 2, "two text attachments");
  assert.equal(await evaluate(composerValue), question, "Pasted files must not replace the existing instruction");
  await settle();
  // The tray scrolls to the newest attachment; reach the first before clicking.
  await evaluate(() => document.querySelector("[data-main-conversation-composer] .composer-collapsed-prompt-card").scrollIntoView({ inline: "start", block: "nearest", behavior: "instant" }));
  await screenshot(variant.name + "-text-attachments");
  await click("[data-main-conversation-composer] .composer-collapsed-prompt-card .composer-collapsed-prompt-main");
  // Native textarea values normalize line endings once a snapshot is editable.
  const expanded = question + text.replace(/\r\n/g, "\n");
  await waitFor(expanded => composerValue() === expanded, "direct text expansion", expanded);
  assert.equal(await evaluate(() => document.querySelectorAll("[data-main-conversation-composer] .composer-collapsed-prompt-card").length), 1, "Expanding one attachment preserves the other");
  await waitFor(() => document.activeElement === document.querySelector("[data-main-conversation-composer] textarea"), "expanded text receives editing focus");
  await screenshot(variant.name + "-text-expanded");
  const scrolling = await evaluate(() => {
    const input = document.querySelector("[data-main-conversation-composer] textarea");
    input.scrollTop = input.scrollHeight;
    return { top: input.scrollTop, height: input.clientHeight, total: input.scrollHeight };
  });
  assert.ok(scrolling.top > 0 && scrolling.total > scrolling.height, "Expanded text must remain scrollable");
  await screenshot(variant.name + "-text-expanded-scrolled");
  await fill("[data-main-conversation-composer] textarea", question);
  await pastePayload(text);
  await waitFor(() => document.querySelectorAll("[data-main-conversation-composer] .composer-collapsed-prompt-card").length === 2, "pasted text reattached after editing");
  await evaluate(() => document.querySelector("[data-main-conversation-composer] .composer-collapsed-prompt-card .composer-attachment-card-remove").click());
  await waitFor(() => document.querySelectorAll("[data-main-conversation-composer] .composer-collapsed-prompt-card").length === 1, "remove only second attachment");
  assert.equal(await evaluate(composerValue), question);
  const count = (await snapshot()).submissions.length;
  await click("[data-main-conversation-composer] .composer-send-button");
  await waitFor(count => window.selectionE2E.snapshot().submissions.length === count + 1, "text attachment submission", count);
  const sent = (await snapshot()).submissions.at(-1);
  assert.deepEqual(sent.contentParts.map(({ type, text }) => ({ type, text })), [{ type: "pasted_text", text }, { type: "text", text: question }]);
  await evaluate(() => window.selectionE2E.complete());
  await waitFor(() => composerValue() === "" && !document.querySelector("[data-main-conversation-composer] .composer-collapsed-prompt-card"), "sent text attachment cleared");
  await click('button[aria-label="Close right sidebar"]');
  await waitFor(() => document.querySelector(".workspace-right-panel")?.getAttribute("aria-hidden") !== "false", "conversation visible for history preview");
  await click(".user-message-pasted-thumb");
  await waitFor(text => document.querySelector(".user-message-pasted-text-content")?.textContent === text, "sent attachment preview", text);
  await screenshot(variant.name + "-text-history");
  await evaluate(() => document.querySelector(".user-message-pasted-text-toggle").scrollIntoView({ block: "center", behavior: "instant" }));
  await click(".user-message-pasted-text-toggle");
  await waitFor(() => !document.querySelector(".user-message-pasted-text-content"), "sent attachment preview collapsed");
  report.cases.push({ variant, kind: "text-attachment", sent, scrolling, checks: ["preserved-instruction", "multiple-attachments", "direct-expansion", "editing-focus", "expanded-scroll", "independent-removal", "snapshot-submission", "history-preview"] });
  writeReport();
  await showWorkspacePanel();
}

function verifySource(part, file, text, quote, intent, comment) {
  assert.equal(part.type, "file_selection");
  assert.equal(part.intent, intent);
  assert.equal(part.comment, comment);
  assert.equal(part.source.workspace, process.env.WUU_FILE_SELECTION_E2E_CWD);
  assert.equal(part.source.path, file);
  assert.equal(part.source.quote, quote);
  assert.ok(part.source.revision, "Selection must capture a file revision");
  const offset = (line, column) => text.split("\n").slice(0, line - 1).reduce((sum, item) => sum + item.length + 1, 0) + column - 1;
  assert.equal(text.slice(offset(part.source.start_line, part.source.start_column), offset(part.source.end_line, part.source.end_column)), quote,
    "Submitted range must resolve to the exact quoted source");
}

async function showWorkspacePanel() {
  await evaluate(() => {
    const panel = document.querySelector(".workspace-right-panel");
    if (panel?.getAttribute("aria-hidden") !== "false") {
      const toggle = Array.from(document.querySelectorAll(".side-panel-toggle-button")).find(button => /right sidebar|右侧栏/i.test(button.getAttribute("aria-label") || ""));
      if (!toggle) throw new Error("Right panel toggle missing");
      toggle.click();
    }
  });
}

async function openFiles() {
  await showWorkspacePanel();
  await click(".workspace-panel-add");
  await clickButton(".workspace-tool-menu", "Files", ".workspace-tool-menu-item");
  await waitFor(() => Boolean(document.querySelector(".workspace-file-tree-frame file-tree-container")?.shadowRoot?.querySelector("[data-item-path]")), "file tree");
}

async function openFile(file) {
  await evaluate(() => {
    const expand = Array.from(document.querySelectorAll("button")).find(button => /expand to full panel|展开为全面板/i.test(button.getAttribute("aria-label") || ""));
    expand?.click();
  });
  // A narrow document hides its docked tree; use the Files tab to choose another resource.
  if (!await evaluate(() => Boolean(document.querySelector('.workspace-file-tree-frame file-tree-container')))) {
    await openFiles();
  }
  await waitFor(file => {
    const root = document.querySelector(".workspace-file-tree-frame file-tree-container")?.shadowRoot;
    return Array.from(root?.querySelectorAll("[data-item-path]") ?? []).some(row => row.getAttribute("data-item-path") === file);
  }, "file tree row ready after expanding", file);
  await evaluate(file => {
    const root = document.querySelector(".workspace-file-tree-frame file-tree-container")?.shadowRoot;
    const row = Array.from(root?.querySelectorAll("[data-item-path]") ?? []).find(row => row.getAttribute("data-item-path") === file);
    if (!row) throw new Error(`File row missing: ${file}`);
    row.click();
  }, file);
  await waitFor(file => window.selectionE2E.snapshot().reads.some(read => read.path === file) && Boolean(document.querySelector(".workspace-file-resource.active .file-selection-surface")), "selection surface", file);
  await waitFor(() => Boolean(document.querySelector(".workspace-document-composer [data-main-conversation-composer]")), "document composer");
  await frame();
}

async function selectFile(file, quote) {
  if (file.endsWith(".md")) {
    await evaluate(quote => {
      const root = document.querySelector(".workspace-file-resource.active .file-selection-content");
      if (!root) throw new Error("Selection content missing");
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const start = node.textContent.indexOf(quote);
        if (start < 0) continue;
        node.parentElement.scrollIntoView({ block: "center" });
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + quote.length);
        window.getSelection().removeAllRanges();
        window.getSelection().addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
        return;
      }
      throw new Error("Markdown selection text missing");
    }, quote);
  } else {
    await waitFor(() => Boolean(document.querySelector(".workspace-file-resource.active .monaco-editor .view-line")), "Monaco content");
    await click(".workspace-file-resource.active .monaco-editor .view-line");
    await press("A", [process.platform === "darwin" ? "meta" : "control"]);
  }
  await waitFor(() => Boolean(document.querySelector(".file-selection-action-menu[role=toolbar]")), "selection toolbar");
  await visibleGeometry(".file-selection-action-menu");
}

async function clickButton(scope, text, selector = "button") {
  await settle();
  const target = await waitFor(({ scope, text, selector }) => {
    const root = document.querySelector(scope) || document;
    const element = Array.from(root.querySelectorAll(selector)).find(button => button.textContent.trim() === text || button.getAttribute("aria-label") === text);
    if (!element || element.disabled) return null;
    element.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
    const hit = document.elementFromPoint(x, y);
    if (!element.contains(hit)) throw new Error(`Button ${text} is obscured by ${hit?.outerHTML.slice(0,400)}`);
    return { x, y };
  }, `button ${text}`, { scope, text, selector });
  await mouseClick(target);
}

async function click(selector) {
  await visibleGeometry(selector);
  await settle();
  const rect = await visibleGeometry(selector);
  const point = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  await evaluate(({ selector, point }) => {
    const element = document.querySelector(selector);
    const hit = document.elementFromPoint(point.x, point.y);
    if (!element.contains(hit)) throw new Error(`Target ${selector} is obscured by ${hit?.outerHTML.slice(0, 400)}`);
  }, { selector, point });
  await mouseClick(point);
}

async function mouseClick(point) {
  await focusWindow();
  const position = { x: Math.round(point.x), y: Math.round(point.y) };
  win.webContents.sendInputEvent({ type: "mouseMove", ...position });
  win.webContents.sendInputEvent({ type: "mouseDown", button: "left", clickCount: 1, ...position });
  win.webContents.sendInputEvent({ type: "mouseUp", button: "left", clickCount: 1, ...position });
  await frame();
}

async function press(keyCode, modifiers = []) {
  await focusWindow();
  win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
  win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
  await frame();
}

async function focusWindow() {
  if (process.platform === "darwin" && win.isVisible() && !win.isFocused()) app.focus({ steal: true });
  win.focus();
  win.webContents.focus();
  await waitFor(() => document.hasFocus(), "native input focus");
}

async function fill(selector, value) {
  await click(selector);
  // Injected Cmd+A does not invoke macOS menu accelerators; use the native edit command.
  win.webContents.selectAll();
  await frame();
  await win.webContents.insertText(value);
  await waitFor(({ selector, value }) => document.querySelector(selector)?.value === value, "typed input", { selector, value });
}

async function visibleGeometry(selector) {
  const rect = await waitFor(selector => {
    const element = document.querySelector(selector);
    if (!element) return null;
    const r = element.getBoundingClientRect();
    return r.width && r.height && r.x >= -1 && r.y >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1
      ? { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom, viewportWidth: innerWidth, viewportHeight: innerHeight } : null;
  }, `visible ${selector}`, selector);
  assert.ok(rect.x >= -1 && rect.y >= -1 && rect.right <= rect.viewportWidth + 1 && rect.bottom <= rect.viewportHeight + 1,
    `${selector} must fit the viewport: ${JSON.stringify(rect)}`);
  return rect;
}

async function checkAnnotationPanel(name, anchorSelector) {
  await frame();
  const geometry = await evaluate(anchorSelector => {
    const anchor = document.querySelector(anchorSelector);
    const owner = anchor?.closest(".composer-frame, .composer-frame-shell, .composer-stack");
    const panel = document.querySelector(".composer-file-selection-card-popover");
    if (!owner || !panel) throw new Error("Missing annotation panel or owning composer");
    const input = panel.querySelector("textarea");
    return { owner: owner.getBoundingClientRect().toJSON(), panel: panel.getBoundingClientRect().toJSON(),
      viewport: { width: innerWidth, height: innerHeight },
      scrollWidth: panel.scrollWidth, clientWidth: panel.clientWidth,
      input: input ? { value: input.value, scrollWidth: input.scrollWidth, clientWidth: input.clientWidth } : null };
  }, anchorSelector);
  report.layoutObservations.push({ name, annotation: geometry });
  assert.ok(geometry.panel.left >= Math.max(0, geometry.owner.left) - 1 &&
    geometry.panel.right <= Math.min(geometry.viewport.width, geometry.owner.right) + 1,
    `${name}: annotation must remain in its owning composer column: ${JSON.stringify(geometry)}`);
  assert.ok(geometry.panel.top >= -1 && geometry.panel.bottom <= geometry.viewport.height + 1,
    `${name}: annotation must stay in the viewport`);
  assert.ok(geometry.scrollWidth <= geometry.clientWidth + 1, `${name}: annotation must not scroll horizontally`);
  if (geometry.input) assert.ok(geometry.input.scrollWidth <= geometry.input.clientWidth + 1,
    `${name}: long annotation text must wrap without horizontal overflow: ${JSON.stringify(geometry.input)}`);
}

async function checkFilePlacement(name) {
  await frame();
  const geometry = await evaluate(() => {
    const host = document.querySelector(".workspace-file-resource.active .file-selection-surface");
    const editor = host.querySelector(".monaco-editor");
    const popup = document.querySelector(".file-selection-popup, .file-selection-action-menu");
    const hostBox = host.getBoundingClientRect();
    const clip = (editor ?? host).getBoundingClientRect();
    let sourceRects;
    if (editor) {
      // Observe native painted selection rows independently of the owned anchor decoration.
      sourceRects = [...editor.querySelectorAll(".selected-text")].map(node => node.getBoundingClientRect());
    } else {
      const ranges = [...(CSS.highlights?.entries() ?? [])].filter(([key]) => key.startsWith("file-selection-"))
        .flatMap(([, highlight]) => [...highlight]).filter(range => host.contains(range.startContainer));
      sourceRects = ranges.flatMap(range => [...range.getClientRects()]);
    }
    sourceRects = sourceRects.map(rect => ({ left: Math.max(clip.left, rect.left), right: Math.min(clip.right, rect.right),
      top: Math.max(clip.top, rect.top), bottom: Math.min(clip.bottom, rect.bottom) })).filter(rect => rect.right > rect.left && rect.bottom > rect.top);
    if (!sourceRects.length) throw new Error("No painted source selection to measure");
    const source = { left: Math.min(...sourceRects.map(rect => rect.left)), right: Math.max(...sourceRects.map(rect => rect.right)),
      top: Math.min(...sourceRects.map(rect => rect.top)), bottom: Math.max(...sourceRects.map(rect => rect.bottom)) };
    const box = popup.getBoundingClientRect();
    const input = popup.querySelector("textarea"), inputBox = input?.getBoundingClientRect();
    return { source, sourceRects, popup: box.toJSON(),
      bounds: { left: Math.max(8, hostBox.left + 8), right: Math.min(innerWidth - 8, hostBox.right - 8), top: Math.max(8, hostBox.top + 8), bottom: Math.min(innerHeight - 8, hostBox.bottom - 8) },
      complete: { left: box.left, right: box.right, top: box.top, bottom: box.bottom },
      input: input ? { width: inputBox.width, clientWidth: input.clientWidth, scrollWidth: input.scrollWidth, value: input.value } : null };
  });
  report.layoutObservations.push({ name, placement: geometry });
  const { source, popup, complete, bounds } = geometry;
  const sourceLeft = Math.max(bounds.left, Math.min(source.left, bounds.right - popup.width));
  assert.ok(Math.abs(popup.left - sourceLeft) <= 4, `${name}: popup must align to the painted source start, clamped to the file surface: ${JSON.stringify(geometry)}`);
  const fullHeight = complete.bottom - complete.top;
  const aboveFits = source.top - bounds.top >= fullHeight + 8;
  const belowFits = bounds.bottom - source.bottom >= fullHeight + 8;
  if (aboveFits) assert.ok(complete.bottom <= source.top + 1, `${name}: prefer above when it fits`);
  else if (belowFits) assert.ok(complete.top >= source.bottom - 1, `${name}: below fallback must clear the source`);
  if (aboveFits || belowFits) assert.ok(!geometry.sourceRects.some(rect => complete.left < rect.right && complete.right > rect.left && complete.top < rect.bottom && complete.bottom > rect.top), `${name}: popup must not obscure selected text`);
  if (geometry.input) assert.ok(geometry.input.scrollWidth <= geometry.input.clientWidth + 1, `${name}: instruction text must wrap without horizontal clipping: ${JSON.stringify(geometry.input)}`);
  return geometry;
}

async function settle() {
  await evaluate(() => Promise.race([
    Promise.all(document.getAnimations().filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime)).map(animation => animation.finished.catch(() => undefined))),
    new Promise(resolve => setTimeout(resolve, 1500)),
  ]));
  await frame();
}

async function screenshot(name) {
  await settle();
  const target = path.join(output, `${name}.png`);
  fs.writeFileSync(target, (await win.webContents.capturePage()).toPNG());
  report.screenshots.push(target);
  return target;
}

function composerValue() {
  return document.querySelector("[data-main-conversation-composer] textarea")?.value;
}
function snapshot() { return evaluate(() => window.selectionE2E.snapshot()); }
function frame() { return evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))); }
function evaluate(fn, argument) {
  return win.webContents.executeJavaScript(`(async () => { const composerValue = ${composerValue.toString()};
    try { return { ok: true, value: await (${fn.toString()})(${JSON.stringify(argument) ?? "undefined"}) }; }
    catch (error) { return { ok: false, error: error.stack || String(error) }; }
  })()`, true).then(result => {
    if (!result.ok) throw new Error(result.error);
    return result.value;
  });
}
async function waitFor(fn, description, argument, timeout = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const result = await evaluate(fn, argument);
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for ${description}`);
}
function writeReport() { fs.writeFileSync(path.join(output, "report.json"), JSON.stringify(report, null, 2)); }
