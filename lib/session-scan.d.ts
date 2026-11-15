/**
 * 会话扫描 —— 夜间整理要从"当天聊过什么"里发现问题。
 *
 * 只做只读扫描：用宿主 `sessionQuery`（若挂载）列出会话、读事件，
 * 提取 user/assistant 文本喂给整理模型。不写任何会话内容、不激活会话。
 */
import { type SessionQueryLike, type SessionRecordLike } from './host.ts';
export interface SessionDigest {
    id: string;
    createdAt?: number;
    title?: string;
    lines: string[];
}
/** 取最近 n 天（含今天）的会话列表；没有 now 参数时按调用时刻。 */
export declare function listRecentSessions(query: SessionQueryLike, options: {
    days: number;
    limit: number;
    signal?: AbortSignal;
}): Promise<SessionRecordLike[]>;
/** 把一场会话读成"人类可读摘要行"（只读字面量文本，忽略工具噪声）。 */
export declare function digestSession(query: SessionQueryLike, sessionId: string, options?: {
    signal?: AbortSignal;
}): Promise<SessionDigest | undefined>;
/** 单场细节总字数上限（超过就截断并在文末标记）。 */
export declare const DETAIL_MAX_TOTAL_CHARS = 60000;
/** 单条工具结果收进细节的字数**默认**上限（config.detail_tool_result_max_chars 覆盖）。 */
export declare const DETAIL_TOOL_RESULT_CHARS = 800;
export interface DetailCapture {
    /** 本次新增的细节正文（可能为空串 = 没有可沉淀的新内容）。 */
    text: string;
    /** 观测时该会话的事件总数（写台账/索引快照用）。 */
    eventsSeen: number;
    /** 观测时最后一个事件的时间戳（没有时间信息则 -1）。 */
    lastTime: number;
    /** true = 会话被轮转/压缩导致事件数变少，本次按 lastTime 之后补收（有断档）。 */
    gap: boolean;
}
export interface CaptureDetailOptions {
    /** 从第几个事件开始收（= 台账里记录的 events_seen；0 = 全收）。 */
    fromSeq: number;
    /** 台账里记录的 last_event_time；gap 分支只收比它新的事件（未知传 -1）。 */
    lastTime?: number;
    maxChars?: number;
    toolResultMaxChars?: number;
    signal?: AbortSignal;
}
/**
 * 把一场会话从 fromSeq 起的新事件沉淀成细节正文。
 *
 * - `events.length >= fromSeq` → 取 `events.slice(fromSeq)`；
 * - 否则（会话被压缩/轮转）→ 取 `time > lastTime` 的，并返回 `gap: true`；
 * - 输出 0 行 → `text` 为空串（调用方不写文件）；观测失败才返回 undefined。
 *
 * 只读：observeSession 观测租约在 finally 里释放，不写任何会话内容。
 */
export declare function captureDetail(query: SessionQueryLike, sessionId: string, options: CaptureDetailOptions): Promise<DetailCapture | undefined>;
