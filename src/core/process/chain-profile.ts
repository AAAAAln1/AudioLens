/**
 * 处理链类型与阶段数量。
 *
 * 独立成轻量模块，避免 UI/Worker 为了阶段数量而引入整条产品链实现。
 */

/** 处理链类型。 */
export type ProcessChain = "competition" | "product";

/** 各处理链固定阶段数。 */
export const CHAIN_STAGE_COUNTS: Readonly<Record<ProcessChain, number>> = {
  competition: 13,
  product: 19,
};

/** 产品固定处理链；运行时不存在模式分支。 */
export const PRODUCT_CHAIN: ProcessChain = "product";
