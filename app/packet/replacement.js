import { readLink, destinationId } from "../registry/links.js";
import { readScope } from "../policy/scope.js";
import {
  choice, flag, integer, list, record, caption, InputError,
} from "../registry/fields.js";

// 换版封包时，同一编排单上一次交付的占用核算状态。
export const REUSE_STATUS = Object.freeze({
  CARRIED: "carried",       // 去处与占用完全相同，整体沿用
  INCREASED: "increased",   // 同一去处占用增加，只计差额
  DECREASED: "decreased",   // 同一去处占用减少，减少部分不抵其他新增
  NEW: "new",               // 本次新出现的去处，全额计入新增
});

export const REUSE_REASON = Object.freeze({
  APPLIED: "applied",                 // 找到同范围前版，按增量判断
  FIRST_DELIVERY: "first-delivery",   // 本编排单尚无交付
  SCOPE_MISMATCH: "scope-mismatch",   // 前版属于另一读者范围，不能沿用
});

export function sameScope(left, right) {
  if (!left || !right || left.reader !== right.reader) return false;
  const leftAreas = new Set(left.areas ?? []);
  const rightAreas = new Set(right.areas ?? []);
  if (leftAreas.size !== rightAreas.size) return false;
  for (const area of leftAreas) {
    if (!rightAreas.has(area)) return false;
  }
  return true;
}

// 同一编排单最近一次交付（交付号最大）。跨编排单的交付不是本单的“前版”。
export function findPreviousShipment(shipments, planId) {
  let previous = null;
  for (const shipment of shipments ?? []) {
    if (shipment.plan !== planId) continue;
    if (!previous || shipment.serial > previous.serial) previous = shipment;
  }
  return previous;
}

function rowKey(item) {
  return item.key ?? destinationId(item.destination);
}

// 逐去处比较本次占用项与前版交付占用项。
// 返回的 addedUnits 严格遵守：同去处增加只计差额；减少计 0（不产生负抵扣）；新去处全额。
export function compareOccupancy(currentItems, previousItems, basisSerial = null) {
  const basis = new Map((previousItems ?? []).map(item => [rowKey(item), item]));
  const rows = currentItems.map(item => {
    const key = rowKey(item);
    const old = basis.get(key) ?? null;
    const previousUnits = old ? old.units : null;
    const delta = old ? item.units - old.units : null;
    let status;
    let addedUnits;
    if (!old) {
      status = REUSE_STATUS.NEW;
      addedUnits = item.units;
    } else if (old.units === item.units) {
      status = REUSE_STATUS.CARRIED;
      addedUnits = 0;
    } else if (item.units > old.units) {
      status = REUSE_STATUS.INCREASED;
      addedUnits = item.units - old.units;
    } else {
      status = REUSE_STATUS.DECREASED;
      addedUnits = 0;
    }
    return {
      key,
      destination: item.destination,
      title: item.title,
      units: item.units,
      previousUnits,
      delta,
      status,
      addedUnits,
      basisSerial: old ? basisSerial : null,
      originCount: item.origins?.length ?? 0,
    };
  });
  const currentKeys = new Set(currentItems.map(rowKey));
  const removed = (previousItems ?? [])
    .filter(item => !currentKeys.has(rowKey(item)))
    .map(item => ({
      key: rowKey(item),
      destination: item.destination,
      title: item.title,
      units: item.units,
      basisSerial,
    }));
  const addedUsed = rows.reduce((sum, row) => sum + row.addedUnits, 0);
  return { rows, removed, addedUsed };
}

// 换版封包的完整占用核算。budget 为本次封包额度，额度判断只看本次实际新增占用。
export function evaluateReplacement(currentItems, options = {}) {
  const {
    shipments = [],
    planId = null,
    scope = null,
    budget = 0,
  } = options;
  const items = currentItems ?? [];
  const fullUsed = items.reduce((sum, item) => sum + item.units, 0);
  const previous = planId === null ? null : findPreviousShipment(shipments, planId);
  const scopeMatched = previous ? sameScope(previous.scope, scope) : false;
  const comparison = compareOccupancy(items, previous?.items ?? [], previous?.serial ?? null);

  let reason;
  let applicable;
  if (!previous) {
    reason = REUSE_REASON.FIRST_DELIVERY;
    applicable = false;
  } else if (!scopeMatched) {
    reason = REUSE_REASON.SCOPE_MISMATCH;
    applicable = false;
  } else {
    reason = REUSE_REASON.APPLIED;
    applicable = true;
  }

  // 范围不一致时前版不能作为沿用依据：所有当前占用都按本次新增计量。
  const rows = comparison.rows.map(row => applicable ? row : {
    ...row,
    addedUnits: row.units,
    basisSerial: null,
  });
  const addedUsed = applicable
    ? rows.reduce((sum, row) => sum + row.addedUnits, 0)
    : fullUsed;
  const carriedUsed = fullUsed - addedUsed;
  return {
    applicable,
    reason,
    basisSerial: previous ? previous.serial : null,
    basisScope: previous ? previous.scope : null,
    scope,
    budget,
    fullUsed,
    carriedUsed,
    addedUsed,
    excess: Math.max(0, addedUsed - budget),
    rows,
    removed: comparison.removed,
  };
}

// 给业务流水/通知用的一句话说明：新占用是多少、沿用依据是哪次交付。
export function replacementSummary(replacement, scopeLabel = null) {
  if (!replacement) return "";
  const scopeText = scopeLabel && replacement.scope ? scopeLabel(replacement.scope) : "";
  if (replacement.reason === REUSE_REASON.APPLIED) {
    const parts = [
      "本次新增占用 " + replacement.addedUsed,
      "沿用占用 " + replacement.carriedUsed,
      "依据交付号 " + replacement.basisSerial,
    ];
    if (scopeText) parts.push("同范围 " + scopeText);
    return parts.join("，");
  }
  if (replacement.reason === REUSE_REASON.SCOPE_MISMATCH) {
    return "前版交付号 " + replacement.basisSerial + " 属于另一读者范围，不能沿用，按全包占用 " +
      replacement.fullUsed + " 计算本次额度";
  }
  return "首次封包，按全包占用 " + replacement.fullUsed + " 计算";
}

function readReplacementRow(raw) {
  record(raw, "换版占用项");
  const destination = readLink(raw.destination);
  return {
    key: destinationId(destination),
    destination,
    title: caption(raw.title, "换版占用名称", 300),
    status: choice(raw.status, "沿用状态", Object.values(REUSE_STATUS)),
    units: integer(raw.units, "本次占用量", 1, 99),
    previousUnits: raw.previousUnits === null || raw.previousUnits === undefined
      ? null
      : integer(raw.previousUnits, "前版占用量", 1, 99),
    delta: raw.delta === null || raw.delta === undefined
      ? null
      : integer(raw.delta, "占用变化", -98, 98),
    addedUnits: integer(raw.addedUnits, "本次新增占用", 0, 99),
    basisSerial: raw.basisSerial === null || raw.basisSerial === undefined
      ? null
      : integer(raw.basisSerial, "沿用依据交付号", 1, 1000000),
  };
}

export function readReplacement(raw) {
  record(raw, "换版沿用核算");
  const rows = list(raw.rows, "换版占用明细", 6400).map(readReplacementRow);
  const basisSerial = raw.basisSerial === null || raw.basisSerial === undefined
    ? null
    : integer(raw.basisSerial, "沿用依据交付号", 1, 1000000);
  return {
    applicable: flag(raw.applicable, "同范围沿用"),
    reason: choice(raw.reason, "核算情形", Object.values(REUSE_REASON)),
    basisSerial,
    basisScope: raw.basisScope === null || raw.basisScope === undefined
      ? null
      : readScope(raw.basisScope),
    scope: readScope(raw.scope),
    budget: integer(raw.budget, "封包额度", 1, 999),
    fullUsed: integer(raw.fullUsed, "全包占用", 0, 9999),
    carriedUsed: integer(raw.carriedUsed, "沿用占用", 0, 9999),
    addedUsed: integer(raw.addedUsed, "本次新增占用", 0, 9999),
    excess: integer(raw.excess, "新增超额", 0, 999),
    rows,
    removed: list(raw.removed ?? [], "前版撤出去处", 6400).map(item => ({
      key: typeof item?.key === "string" ? item.key : "",
      title: caption(item?.title ?? "", "撤出去处名称", 300),
      units: integer(item?.units, "撤出占用量", 1, 99),
      basisSerial: item?.basisSerial === null || item?.basisSerial === undefined
        ? null
        : integer(item.basisSerial, "前版交付号", 1, 1000000),
    })),
  };
}

// 供工作副本校验：换版核算所依据的交付号必须真实存在且属于同一编排单。
export function assertReplacementBasis(replacement, shipments, planId) {
  if (!replacement || replacement.basisSerial === null) return;
  const basis = shipments.find(row => row.serial === replacement.basisSerial);
  if (!basis || basis.plan !== planId) {
    throw new InputError("交付单", "换版沿用依据无法追溯至本编排单的已交付记录");
  }
}
