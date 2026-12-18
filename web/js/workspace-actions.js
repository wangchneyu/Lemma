// 任务恢复动作：恢复 / 补资料 / 重派。
import { AGENT_LABEL, confirmDialog, post, toast } from "./util.js";
import { refreshAll } from "./workspace-sync.js";

// 任务恢复提交：侧栏与任务板共用。
export async function submitTaskRecovery(form) {
	const button = form.querySelector("button[type='submit']") ?? form.querySelector("button");
	const note = String(form.elements?.note?.value ?? "").trim();
	if (!note || !button || button.disabled) return;
	button.disabled = true;
	try {
		await post(`/api/tasks/${encodeURIComponent(form.dataset.recoverTask)}/recover`, { action: "resume", note });
		toast("已恢复任务，执行进度会自动更新");
		await refreshAll();
	} catch (err) {
		toast(`恢复失败：${err.message}`);
	} finally {
		button.disabled = false;
	}
}

// 任务补资料：沿用原会话续接，可选引用本任务最新结果。
export async function submitSupply(form) {
	const taskId = form.dataset.supplyTask;
	const note = String(form.elements?.note?.value ?? "").trim();
	const resultId = String(form.elements?.resultId?.value ?? "").trim();
	const button = form.querySelector("button[type='submit']");
	if (!note) { toast("请填写补充资料或处理依据"); return; }
	const ok = await confirmDialog({ title: `补资料后续跑 ${taskId}`, message: `将用补充资料续接原成员会话（${resultId ? `引用 ${resultId}，` : ""}产生一次成员派工），原失败证据保留。`, confirmText: "继续" });
	if (!ok) return;
	if (button) button.disabled = true;
	try {
		await post(`/api/tasks/${encodeURIComponent(taskId)}/recover`, { action: "supply", note, ...(resultId ? { result_id: resultId } : {}) });
		toast(`已为 ${taskId} 补充资料，成员会续接原会话`);
		await refreshAll();
	} catch (err) {
		toast(`补资料失败：${err.message}`);
	} finally {
		if (button) button.disabled = false;
	}
}

// 任务重派/换模型：成立新的独立会话，保留失败证据与验收标准。
export async function submitReassign(form) {
	const taskId = form.dataset.reassignTask;
	const [member, model] = String(form.elements?.target?.value ?? "").split("|");
	const note = String(form.elements?.note?.value ?? "").trim();
	const button = form.querySelector("button[type='submit']");
	if (!member) { toast("请选择接手成员"); return; }
	if (!note) { toast("请填写交接说明（保留失败证据与换人理由）"); return; }
	const name = AGENT_LABEL[member] ?? member;
	const ok = await confirmDialog({ title: `重派 ${taskId} → ${name}`, message: `${model ? `使用模型 ${model}，` : ""}将开启新的独立会话并从已有改动基线继续；原失败记录与验收标准保留。`, confirmText: "重派" });
	if (!ok) return;
	if (button) button.disabled = true;
	try {
		await post(`/api/tasks/${encodeURIComponent(taskId)}/recover`, { action: "reassign", member, ...(model ? { model } : {}), note });
		toast(`已重派 ${taskId} → ${name}${model ? `（${model}）` : ""}，进度会自动更新`);
		await refreshAll();
	} catch (err) {
		toast(`重派失败：${err.message}`);
	} finally {
		if (button) button.disabled = false;
	}
}
