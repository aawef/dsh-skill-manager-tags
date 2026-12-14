// 标签改名（界面 + HTTP + 服务层）— 给两个标签列表页共用的「改名」能力
//
// 覆盖：
//   1. 服务层：去空白、空名/重名拒绝、ID 与技能关联不变、表达式同步改写（含需要引号的新名）
//   2. HTTP：/tags/rename 的 400 / 404 / 409 / 200 与落库结果
//   3. 界面：主页面与「tag 联系 skill」左列都有「改名」按钮，弹窗提交走 /tags/rename

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { createServices } from "../src/service.js";
import { createMemoryRepository } from "../src/storage/repository.js";
import { createApiHandler } from "../src/api.js";

async function boot() {
	const repo = createMemoryRepository();
	const s = createServices(repo);
	await s.ready();
	await s.tags.create("t1", "前端");
	await s.tags.create("t2", "后端");
	await s.tags.linkSkill("alpha", ["t1"]);
	return { s, repo };
}

async function bootHttp() {
	const { s, repo } = await boot();
	const handler = createApiHandler(s, null, () => [{ name: "alpha" }]);
	const server = http.createServer((req, res) => void handler(req, res));
	await new Promise((r) => server.listen(0, r));
	const port = server.address().port;
	const call = async (path, body) => {
		const r = await fetch(`http://127.0.0.1:${port}/skill-tag/api${path}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body ?? {}),
		});
		return { status: r.status, ...(await r.json()) };
	};
	return { s, repo, call, close: () => new Promise((r) => server.close(r)) };
}

// ── 服务层 ──────────────────────────────────────────────────────────────────

test("服务层改名：去首尾空白；tagId 与技能关联不变；表达式同步为新名", async () => {
	const { s } = await boot();
	await s.templates.create("tpl-1", "组", { expression: "前端+后端" });
	await s.workspaces.setExpression("ws-1", "前端");
	await s.conversations.create("conv-1", "ws-1");

	const rec = await s.tags.rename("t1", "  Frontend  ");
	assert.equal(rec.tagId, "t1");
	assert.equal(rec.name, "Frontend");
	assert.equal(s.tags.get("t1").name, "Frontend");
	assert.deepEqual(s.tags.tagsForSkill("alpha"), ["t1"], "改名不得动技能关联");
	assert.equal(s.templates.get("tpl-1").expression, "Frontend+后端", "按 token 原位替换，保留原有空白写法");
	assert.equal(s.workspaces.get("ws-1").expression, "Frontend");
	assert.equal(s.conversations.own("conv-1").expression, "Frontend");
	// 标签组仍可校验通过（引用没有指向旧名）
	assert.equal(s.templates.validate(s.templates.get("tpl-1").expression).ok, true);
});

test("服务层改名：新名含空格/运算符时表达式自动加引号", async () => {
	const { s } = await boot();
	await s.templates.create("tpl-1", "组", { expression: "前端+后端" });
	await s.tags.rename("t1", "前端 开发");
	assert.equal(s.templates.get("tpl-1").expression, '"前端 开发"+后端', "加引号的同时保留原有运算符空白");
	assert.equal(s.templates.validate(s.templates.get("tpl-1").expression).ok, true);
});

test("服务层改名：空名、重名拒绝且不落库", async () => {
	const { s, repo } = await boot();
	await assert.rejects(() => s.tags.rename("t1", "   "), /不能为空/);
	await assert.rejects(() => s.tags.rename("t1", "后端"), /already exists/);
	assert.equal(s.tags.get("t1").name, "前端");
	assert.equal((await repo.listTags()).get("t1").name, "前端");
});

test("服务层改名：改成同名是幂等的；重启（重新 loadAll）后新名字还在", async () => {
	const { s, repo } = await boot();
	await s.tags.rename("t1", "Frontend");
	const again = await s.tags.rename("t1", "Frontend");
	assert.equal(again.name, "Frontend");

	const s2 = createServices(repo);
	await s2.ready();
	assert.equal(s2.tags.get("t1").name, "Frontend");
	assert.deepEqual(s2.tags.tagsForSkill("alpha"), ["t1"]);
});

// ── HTTP ───────────────────────────────────────────────────────────────────

test("API /tags/rename：成功返回新标签，/state 与表达式同步更新", async () => {
	const { call, close } = await bootHttp();
	try {
		await call("/templates", { templateId: "tpl-1", name: "组", expression: "前端+后端" });
		const d = await call("/tags/rename", { tagId: "t1", name: " Frontend " });
		assert.equal(d.status, 200);
		assert.equal(d.ok, true);
		assert.equal(d.tag.tagId, "t1");
		assert.equal(d.tag.name, "Frontend");

		const st = await call("/state", {});
		assert.equal(st.tags.find((t) => t.tagId === "t1").name, "Frontend");
		assert.equal(st.skillLinks.find((l) => l.skillId === "alpha").tagIds[0], "t1", "关联按 tagId 保留");
		assert.equal(st.templates.find((t) => t.templateId === "tpl-1").expression, "Frontend+后端");
	} finally {
		await close();
	}
});

test("API /tags/rename：空名 400、缺 tagId 400、不存在 404、重名 409", async () => {
	const { call, close } = await bootHttp();
	try {
		let d = await call("/tags/rename", { tagId: "t1", name: "   " });
		assert.equal(d.status, 400);
		assert.equal(d.ok, false);
		assert.match(d.error, /不能为空/);

		d = await call("/tags/rename", { name: "x" });
		assert.equal(d.status, 400);

		d = await call("/tags/rename", { tagId: "nope", name: "x" });
		assert.equal(d.status, 404);
		assert.equal(d.ok, false);

		d = await call("/tags/rename", { tagId: "t1", name: "后端" });
		assert.equal(d.status, 409);
		assert.equal(d.code, "DUPLICATE_TAG_NAME");

		const st = await call("/state", {});
		assert.equal(st.tags.find((t) => t.tagId === "t1").name, "前端", "失败不得改动数据");
	} finally {
		await close();
	}
});
