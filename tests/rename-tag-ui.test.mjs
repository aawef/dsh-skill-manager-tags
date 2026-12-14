// 标签改名 —— 真实组件交互流程（无浏览器：迷你 React 运行时直接跑 lib/client.js）
//
// 覆盖：主页面与「tag 联系 skill」左列都能：点「改名」→ 弹窗回显旧名 → 输入新名 →
// 保存 → POST /tags/rename → 刷新后显示新名并提示；服务端失败时留在弹窗并报错。

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = fs.readFileSync(path.join(HERE, "..", "lib", "client.js"), "utf8");

function makeRuntime() {
	const stores = new Map();
	const pendingEffects = [];
	function storeOf(Comp) {
		let s = stores.get(Comp);
		if (!s) { s = { hooks: [], cursor: 0 }; stores.set(Comp, s); }
		return s;
	}
	const react = {
		createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) }),
		Fragment: Symbol("Fragment"),
		useState(init) {
			const s = storeOf(react.__cur);
			const i = s.cursor++;
			if (!(i in s.hooks)) s.hooks[i] = typeof init === "function" ? init() : init;
			return [s.hooks[i], (next) => { s.hooks[i] = typeof next === "function" ? next(s.hooks[i]) : next; }];
		},
		useRef(init) {
			const s = storeOf(react.__cur);
			const i = s.cursor++;
			if (!(i in s.hooks)) s.hooks[i] = { current: init ?? null };
			return s.hooks[i];
		},
		useEffect(fn) { storeOf(react.__cur).cursor++; pendingEffects.push(fn); },
		useMemo(fn) { storeOf(react.__cur).cursor++; return fn(); },
		useCallback(fn) { storeOf(react.__cur).cursor++; return fn; },
	};
	function renderComponent(Comp, props) {
		const s = storeOf(Comp);
		s.cursor = 0;
		const prev = react.__cur;
		react.__cur = Comp;
		try { return Comp(props); } finally { react.__cur = prev; }
	}
	function expand(node, depth = 0) {
		if (node === null || node === undefined || node === false) return node;
		if (typeof node !== "object") return node;
		if (depth > 40) return node;
		if (typeof node.type === "function") return expand(renderComponent(node.type, node.props), depth + 1);
		return { ...node, children: (node.children ?? []).map((c) => expand(c, depth + 1)) };
	}
	async function settle(Comp, props, rounds = 6) {
		let tree = null;
		for (let r = 0; r < rounds; r += 1) {
			pendingEffects.length = 0;
			tree = expand(renderComponent(Comp, props));
			for (const fn of pendingEffects.splice(0, pendingEffects.length)) { try { fn(); } catch { /* 断言由结构承担 */ } }
			await new Promise((res) => setTimeout(res, 0));
			await new Promise((res) => setTimeout(res, 0));
		}
		tree = expand(renderComponent(Comp, props));
		await new Promise((res) => setTimeout(res, 0));
		return expand(renderComponent(Comp, props));
	}
	return { react, settle };
}

function makeBackend() {
	const db = {
		tags: [{ tagId: "t-a", name: "A", createdAt: "2026-01-01T00:00:00.000Z" }, { tagId: "t-b", name: "B", createdAt: "2026-01-01T00:00:00.000Z" }],
		skillLinks: [{ skillId: "alpha", tagIds: ["t-a"] }],
		templates: [{ templateId: "tpl-1", name: "组", expression: "A+B" }],
		workspaces: [], conversations: [],
	};
	const box = { calls: [], failNext: false, db };
	box.fetch = async (url, init) => {
		const p = String(url).replace("/skill-tag/api", "");
		const body = init?.body ? JSON.parse(init.body) : null;
		box.calls.push({ path: p, body });
		if (p === "/state") return { json: async () => ({ ok: true, ...db }) };
		if (p === "/skills") return { json: async () => ({ ok: true, skills: [{ name: "alpha", path: "C:\\s\\alpha\\SKILL.md" }], stale: [] }) };
		if (p === "/tags/rename" && init?.method === "POST") {
			if (box.failNext) return { json: async () => ({ ok: false, error: "模拟服务端故障" }) };
			const t = db.tags.find((x) => x.tagId === body.tagId);
			if (!t) return { json: async () => ({ ok: false, error: "not found" }) };
			if (db.tags.some((x) => x.tagId !== t.tagId && x.name === body.name)) return { json: async () => ({ ok: false, error: "已存在" }) };
			const old = t.name;
			t.name = body.name;
			for (const tpl of db.templates) tpl.expression = tpl.expression.split(old).join(body.name);
			return { json: async () => ({ ok: true, tag: { ...t } }) };
		}
		return { json: async () => ({ ok: false, error: "not found " + p }) };
	};
	return box;
}

/** 载入 client.js 并注册 settings.section；返回真实的 Section 组件与 settle 包装 */
function loadSection(rt, box) {
	let Section = null;
	const pendingReg = [];
	const sandbox = {
		console, setTimeout, clearTimeout,
		fetch: (...a) => box.fetch(...a),
		window: {
			confirm: () => true,
			__ModuleLoader__: {
				load: ({ factory }) => {
					const exp = factory((name) => (name === "react" ? rt.react : {}));
					exp.apply({
						effect: (fn) => fn(),
						slots: { inject: (_n, fn) => fn(), register: (o, C) => { if (o.name === "settings.section") Section = C; } },
					});
				},
			},
		},
	};
	sandbox.globalThis = sandbox;
	vm.runInNewContext(SOURCE, sandbox, { filename: "lib/client.js" });
	assert.equal(typeof Section, "function", "settings.section 应已注册");
	return { Section, settle: (rounds = 6) => rt.settle(Section, {}, rounds) };
}

function walk(node, visit) {
	if (node === null || node === undefined || node === false) return;
	if (typeof node !== "object") { visit(node); return; }
	visit(node);
	for (const c of node.children ?? []) walk(c, visit);
}
const texts = (node) => { const out = []; walk(node, (n) => { if (typeof n === "string") out.push(n); }); return out; };
const allText = (node) => texts(node).join("|");
const find = (node, pred) => { const hits = []; walk(node, (n) => { if (n && typeof n === "object" && n.type !== undefined && pred(n)) hits.push(n); }); return hits; };
const btn = (node, label) => find(node, (n) => n.type === "button" && texts(n).join("") === label);

test("主页面改名流程：点「改名」→ 弹窗回显旧名 → 输入新名保存 → 发请求、刷新列表、提示成功", async () => {
	const rt = makeRuntime();
	const box = makeBackend();
	const { settle } = loadSection(rt, box);
	let tree = await settle();
	assert.match(allText(tree), /标签 \(2\)/);

	find(tree, (n) => n.props?.["data-skill-tag-rename"] === "t-a")[0].props.onClick();
	tree = await settle();
	const modal = find(tree, (n) => n.props?.["data-skill-tag-rename-modal"] === "t-a");
	assert.equal(modal.length, 1, "弹窗打开");
	const input = find(modal[0], (n) => n.type === "input" && n.props?.placeholder === "新的标签名称")[0];
	assert.equal(input.props.value, "A", "回显当前名称");
	assert.equal(find(modal[0], (n) => n.props?.["data-skill-tag-rename-confirm"] === "t-a")[0].props.disabled, true, "未修改时保存禁用");

	input.props.onChange({ target: { value: "  Alpha  " } });
	tree = await settle();
	const confirm = find(tree, (n) => n.props?.["data-skill-tag-rename-confirm"] === "t-a")[0];
	assert.equal(confirm.props.disabled, false, "输入合法新名后保存可用");
	confirm.props.onClick();
	tree = await settle();

	const calls = box.calls.filter((c) => c.path === "/tags/rename");
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0].body, { tagId: "t-a", name: "Alpha" }, "提交前应去首尾空白");
	assert.equal(find(tree, (n) => n.props?.["data-skill-tag-rename-modal"]).length, 0, "成功后弹窗关闭");
	assert.match(allText(tree), /标签已改名为「Alpha」/);
	assert.match(allText(tree), /Alpha/);
	assert.doesNotMatch(allText(tree), /\|A\|/, "旧名不应残留");
});

test("主页面改名流程：服务端失败时留在弹窗并显示错误，列表不变", async () => {
	const rt = makeRuntime();
	const box = makeBackend();
	const { settle } = loadSection(rt, box);
	let tree = await settle();
	find(tree, (n) => n.props?.["data-skill-tag-rename"] === "t-b")[0].props.onClick();
	tree = await settle();
	find(tree, (n) => n.type === "input" && n.props?.placeholder === "新的标签名称")[0].props.onChange({ target: { value: "Beta" } });
	tree = await settle();
	box.failNext = true;
	find(tree, (n) => n.props?.["data-skill-tag-rename-confirm"] === "t-b")[0].props.onClick();
	tree = await settle();

	assert.match(allText(tree), /改名失败: 模拟服务端故障/);
	assert.equal(find(tree, (n) => n.props?.["data-skill-tag-rename-modal"] === "t-b").length, 1, "失败后弹窗保持打开，可重试");
	assert.equal(box.db.tags.find((t) => t.tagId === "t-b").name, "B", "数据未被改动");
	assert.equal(find(tree, (n) => n.props?.["data-skill-tag-rename"] === "t-b").length >= 1, true);
});

test("tag 联系 skill 左列改名流程：不改变当前选中标签，成功后当前标签名同步更新", async () => {
	const rt = makeRuntime();
	const box = makeBackend();
	const { settle } = loadSection(rt, box);
	let tree = await settle();
	btn(tree, "tag 联系 skill")[0].props.onClick();
	tree = await settle();
	assert.match(allText(tree), /tag 联系 skill/);

	// 先选中 t-a（真实点击行）
	const rowA = find(tree, (n) => n.type === "div" && n.props?.title === "点击选中")[0];
	rowA.props.onClick();
	tree = await settle();
	assert.match(allText(tree), /当前标签: A/);

	find(tree, (n) => n.props?.["data-skill-tag-rename"] === "t-a")[0].props.onClick({ stopPropagation() {} });
	tree = await settle();
	const modal = find(tree, (n) => n.props?.["data-skill-tag-rename-modal"] === "t-a");
	assert.equal(modal.length, 1, "左列页打开的是同一个改名弹窗");
	assert.equal(find(modal[0], (n) => n.type === "input" && n.props?.placeholder === "新的标签名称")[0].props.value, "A");

	find(tree, (n) => n.type === "input" && n.props?.placeholder === "新的标签名称")[0].props.onChange({ target: { value: "Alpha" } });
	tree = await settle();
	find(tree, (n) => n.props?.["data-skill-tag-rename-confirm"] === "t-a")[0].props.onClick();
	tree = await settle();

	const calls = box.calls.filter((c) => c.path === "/tags/rename");
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0].body, { tagId: "t-a", name: "Alpha" });
	assert.equal(find(tree, (n) => n.props?.["data-skill-tag-rename-modal"]).length, 0, "成功后弹窗关闭");
	assert.match(allText(tree), /当前标签: Alpha/, "右列标题的当前标签同步为新名");
	assert.match(allText(tree), /Alpha/, "左列显示新名");
	assert.match(allText(tree), /已关联 1 个 Skill|1 skill/, "关联数量不变、页面仍是同一个标签");
	assert.equal(box.db.skillLinks[0].tagIds[0], "t-a", "技能关联按 ID 保留");
});
