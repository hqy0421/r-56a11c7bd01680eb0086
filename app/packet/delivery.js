import { latestEdition, readIssue } from "../help/publication.js";
import { inspectLink, summarizeDecisions } from "../policy/decision.js";
import { contextFor, readScope } from "../policy/scope.js";
import { caption, identifier, integer, list, nextSerial, record, InputError } from "../registry/fields.js";
import { allocateDestinations, readAllocations } from "./allocation.js";
import { readPlan } from "./plan.js";
import { evaluateReplacement, readReplacement } from "./replacement.js";

export function reviewPacket(catalog, raw, editions, shipments = []) {
  const plan = readPlan(raw);
  const context = contextFor("packet", plan.scope);
  const blockers = [];
  const omitted = [];
  const rows = [];
  const sources = [];
  for (const article of plan.articles) {
    const edition = latestEdition(editions, article);
    if (!edition) {
      blockers.push({ id: article, label: article, reasons: ["unpublished"] });
      continue;
    }
    sources.push({ article, issue: edition.issue, title: edition.title });
    if (context.reader === "public" && edition.scope.reader === "staff") {
      blockers.push({ id: article, label: edition.title, reasons: ["reader-denied"] });
      continue;
    }
    for (const entry of edition.entries) {
      const decision = inspectLink(catalog, entry.destination, context);
      rows.push({ article, issue: edition.issue, entry, decision });
      if (!decision.allowed) {
        const issue = {
          id: entry.id,
          label: edition.title + " / " + entry.label,
          reasons: decision.reasons,
        };
        (entry.required ? blockers : omitted).push(issue);
      }
    }
  }
  const allocation = allocateDestinations(rows, plan.budget);
  // 换版封包按本次实际新增占用判断额度：同范围前版可沿用，增量规则见 replacement.js。
  const replacement = evaluateReplacement(allocation.items, {
    shipments,
    planId: plan.id,
    scope: plan.scope,
    budget: plan.budget,
  });
  if (!allocation.items.length) {
    blockers.push({ id: plan.id, label: plan.title, reasons: ["no-content"] });
  }
  if (replacement.excess > 0) {
    blockers.push({
      id: plan.id,
      label: plan.title,
      reasons: ["over-budget"],
      occupancy: {
        judged: replacement.addedUsed,
        full: allocation.used,
        budget: plan.budget,
        applicable: replacement.applicable,
        basisSerial: replacement.basisSerial,
      },
    });
  }
  return {
    sealable: blockers.length === 0,
    sources,
    blockers,
    omitted,
    rows,
    allocation,
    replacement,
    revision: catalog.data.revision,
    summary: summarizeDecisions(rows.map(row => row.decision)),
  };
}

export function readShipment(raw) {
  record(raw, "交付单");
  const items = readAllocations(raw.items);
  const used = items.reduce((sum, item) => sum + item.units, 0);
  const budget = integer(raw.budget, "封包额度", 1, 999);
  const replacement = raw.replacement === undefined || raw.replacement === null
    ? null
    : readReplacement(raw.replacement);
  if (!items.length || used !== raw.used) {
    throw new InputError("交付单", "占用明细与封包额度不符");
  }
  if (replacement) {
    if (replacement.fullUsed !== used) {
      throw new InputError("交付单", "换版占用核算与完整交付明细不符");
    }
    // 换版封包的额度按本次新增占用判断；无沿用核算（首次/范围不符）仍要求全包不超额。
    const judgedUsed = replacement.applicable ? replacement.addedUsed : used;
    if (judgedUsed > budget) {
      throw new InputError("交付单", "本次新增占用超出封包额度");
    }
  } else if (used > budget) {
    throw new InputError("交付单", "占用明细与封包额度不符");
  }
  return {
    serial: integer(raw.serial, "交付号", 1, 1000000),
    plan: identifier(raw.plan, "编排编号"),
    title: caption(raw.title, "封包标题"),
    version: integer(raw.version, "编排版次", 1, 1000000),
    revision: integer(raw.revision, "封包登记册", 1, 1000000),
    scope: readScope(raw.scope),
    budget,
    used,
    addedUsed: replacement ? replacement.addedUsed : used,
    newUsed: replacement ? replacement.addedUsed : used,
    carriedUsed: replacement ? replacement.carriedUsed : 0,
    reuseBasis: replacement ? replacement.basisSerial : null,
    replacement,
    reuse: replacement,
    items,
    omitted: list(raw.omitted, "省略引用", 6400).map(readIssue),
  };
}

export function sealPacket(catalog, raw, editions, shipments = []) {
  const plan = readPlan(raw);
  const review = reviewPacket(catalog, plan, editions, shipments);
  if (!review.sealable) {
    return {
      ok: false,
      review,
      shipment: null,
      addedUsed: review.replacement.addedUsed,
      replacement: review.replacement,
    };
  }
  // 仅在本编排单已有前版交付时保存换版核算；首次封包保持原有交付单形态。
  const replacement = review.replacement.basisSerial === null ? null : review.replacement;
  const shipment = readShipment({
    serial: nextSerial(shipments, "serial"),
    plan: plan.id,
    title: plan.title,
    version: plan.version,
    revision: review.revision,
    scope: plan.scope,
    budget: plan.budget,
    used: review.allocation.used,
    items: review.allocation.items,
    omitted: review.omitted,
    replacement,
  });
  return {
    ok: true,
    review,
    shipment,
    addedUsed: shipment.addedUsed,
    replacement: shipment.replacement,
  };
}

export function shipmentManifest(raw) {
  const shipment = readShipment(raw);
  const manifest = {
    format: "local-reference-packet-v1",
    delivery: shipment.serial,
    title: shipment.title,
    audience: shipment.scope.reader,
    scope: shipment.scope,
    catalogRevision: shipment.revision,
    units: shipment.used,
    addedUnits: shipment.addedUsed,
    carriedUnits: shipment.carriedUsed,
    documents: shipment.items.map(item => ({
      page: item.destination.key,
      section: item.destination.section,
      title: item.title,
      units: item.units,
      sources: item.origins.map(origin => ({
        article: origin.article,
        edition: origin.issue,
        citation: origin.citation,
      })),
    })),
  };
  if (shipment.replacement) {
    manifest.versionReplacement = {
      basisDelivery: shipment.replacement.basisSerial,
      applicable: shipment.replacement.applicable,
      reason: shipment.replacement.reason,
      basisScope: shipment.replacement.basisScope,
      scope: shipment.replacement.scope,
      newOccupancy: shipment.replacement.addedUsed,
      carriedOccupancy: shipment.replacement.carriedUsed,
      budget: shipment.replacement.budget,
      excess: shipment.replacement.excess,
      items: shipment.replacement.rows.map(row => ({
        destination: row.key,
        title: row.title,
        status: row.status,
        previousUnits: row.previousUnits,
        units: row.units,
        delta: row.delta,
        addedUnits: row.addedUnits,
        basisDelivery: row.basisSerial,
      })),
    };
  }
  return manifest;
}

export {
  evaluateReplacement,
  readReplacement,
  sameScope,
  compareOccupancy,
  findPreviousShipment,
  replacementSummary,
} from "./replacement.js";
