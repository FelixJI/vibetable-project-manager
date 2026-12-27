import type { Authority } from "./authority.ts";
import { SAVE_ACTIONS } from "./commit-outcome.ts";

type SaveState = Pick<Authority, "pending" | "notice" | "applied" | "cancelled" | "canDiscard" | "ready" | "preview" | "model">;
interface Guidance {
  readonly banner: string;
  readonly summary: string;
  readonly editor: string;
}

/** 设置与总览共用宿主证据和实际可用操作。冷重开只恢复请求身份，核验成功也不会自动生成预览。 */
export function saveGuidance(state: SaveState, hasForm: boolean): Guidance | null {
  const { pending, notice } = state;
  if (!pending) return null;
  const { recover, refresh, discard, configure } = SAVE_ACTIONS;
  if (state.applied) return {
    banner: `已保存（宿主回执已确认），但本地恢复标识尚未清除：请「${recover}」重试清理；清理前不能发起新的保存。`,
    summary: "原请求已应用，恢复标识待清理：只能查询原请求。",
    editor: `已保存（宿主回执已确认），但本地恢复标识尚未清除：请先到设置「${recover}」重试清理；清理前不能继续编辑保存。`,
  };
  const form = hasForm ? "表单输入已保留。" : "重开后只有请求身份，没有原表单。";
  if (pending.phase === "submitted") {
    // 拒绝后本地标识未能写回 prepared。原拒绝提示包含当前禁用的操作，只保留其错误凭据。
    if (notice?.stage === "submit") {
      const locked = `宿主已明确拒绝本次提交，未写入业务数据，但本地恢复标识更新失败：本会话只能「${recover}」，不能放弃或再次提交。\n${notice.code}：${notice.detail}`;
      return {
        banner: locked + "\n" + form,
        summary: "宿主已明确拒绝，尚未写入业务数据；恢复标识更新失败，本会话只能查询原请求。",
        editor: locked + (hasForm ? " 编辑器输入已保留。" : ""),
      };
    }
    if (state.cancelled) return {
      banner: `宿主在写入前取消了本次确认，未写入业务数据，但本地恢复标识写回失败：本会话只能「${recover}」重试恢复，不能放弃或再次提交；不会自动重提。` + form,
      summary: "宿主已取消，尚未写入业务数据；恢复标识写回失败，本会话只能查询原请求。",
      editor: `宿主在写入前取消了本次确认，未写入业务数据，但本地恢复标识写回失败：请先到设置「${recover}」重试恢复；恢复前不能继续编辑，不会自动重提。`,
    };
    return {
      banner: `保存结果待核验（可能已写入）。${form}请到设置「${recover}」，不会自动重提。`,
      summary: `保存结果待核验。${form}请用「${recover}」查询原请求。不会自动重提。`,
      editor: `保存结果待核验（可能已写入）：请先到设置「${recover}」，不会自动重提；核验前不能继续编辑。`,
    };
  }
  if (!state.ready && state.model?.status !== "completed") {
    const actions = state.canDiscard ? `「${recover}」或「${discard}」` : `「${recover}」`;
    const evidence = notice ? `${notice.code}：${notice.detail}。` : "";
    const blocked = `${evidence}映射尚未就绪，不能刷新预览或确认保存。请到设置${actions}。`;
    return { banner: blocked, summary: blocked, editor: blocked };
  }
  const recheck = state.ready ? `「${refresh}」` : `先点「${configure}」再点「${refresh}」`;
  if (notice) {
    const evidence = notice.stage === "submit"
      ? "预览已失效：宿主明确拒绝，尚未写入业务数据。"
      : "原预览已清除：重新核验预览未完成（宿主状态 prepared，原请求尚未提交）。";
    const next = `可选择「${discard}」后重新办理，或${recheck}。`;
    const message = state.ready ? notice.message : `${evidence}${notice.code}：${notice.detail}。${next}`;
    return {
      banner: message + form,
      summary: evidence + next,
      editor: message + (hasForm ? " 编辑器输入已保留。" : ""),
    };
  }
  if (!state.canDiscard) {
    const verify = `「${recover}」或${recheck}`;
    return {
      banner: `存在重开的待核验事务。重开后只有请求身份，没有原表单：请先到设置${verify}确认宿主状态，再放弃或确认。`,
      summary: `重开的待核验事务尚未核验宿主状态：请先${verify}。`,
      editor: `存在重开的待核验事务：请先到设置${verify}确认宿主状态，再放弃或确认；核验前不能继续编辑。`,
    };
  }
  if (!state.preview) {
    const missing = `宿主已确认原请求尚未提交。尚无可提交的预览，请在设置${recheck}，或「${discard}」。`;
    return { banner: missing, summary: missing, editor: missing };
  }
  if (!state.ready) {
    const reconfigure = `预览尚未保存。请到设置先点「${configure}」再点「${SAVE_ACTIONS.submit}」，或「${discard}」。`;
    return { banner: reconfigure, summary: reconfigure, editor: reconfigure };
  }
  return { banner: "", summary: "预览待确认，尚未保存。", editor: "存在待核验事务：请先到设置确认保存或放弃，再继续编辑。" };
}
