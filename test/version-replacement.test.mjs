import test from "node:test";
import assert from "node:assert/strict";
import initial from "../fixtures/workspace.json" with { type: "json" };
import { Catalog } from "../app/registry/catalog.js";
import { DeskSession } from "../app/desk/session.js";
import { readWorkspace } from "../app/desk/workspace.js";
import {
  sealPacket,
  shipmentManifest,
  evaluateReplacement,
  compareOccupancy,
  sameScope,
} from "../app/packet/delivery.js";

const session = () => new DeskSession(structuredClone(initial));
const PUBLIC = { reader: "public", areas: ["manual", "service"] };
const STAFF = { reader: "staff", areas: ["manual", "service", "office"] };

function publishedPair(desk) {
  desk.publish("first-day");
  desk.publish("front-desk");
}

function destinationKeys(shipment) {
  return shipment.items.map(item => item.key).sort();
}

test("first seal counts the whole package and stores no reuse record", () => {
  const desk = session();
  publishedPair(desk);
  const result = desk.seal("starter-kit");
  assert.equal(result.ok, true);
  assert.equal(result.shipment.serial, 1);
  assert.equal(result.shipment.used, 6);
  assert.equal(result.shipment.items.length, 4);
  assert.equal(result.shipment.replacement, null);
  assert.equal(result.shipment.addedUsed, 6);
  assert.equal(result.review.replacement.applicable, false);
  assert.equal(result.review.replacement.reason, "first-delivery");
  assert.equal(result.review.replacement.addedUsed, 6);
  assert.deepEqual(destinationKeys(result.shipment), [
    "delivery#hours", "delivery#index", "welcome#start", "welcome#terms",
  ]);
});

test("refreshed signing source with same destination and units is reused at zero new occupancy", () => {
  const desk = session();
  publishedPair(desk);
  const first = desk.seal("starter-kit");
  const originalManifest = shipmentManifest(first.shipment);

  // 额度下调到低于全包占用；刷新第一篇文章的签发来源（版次 + 签发号），去处与占用不变。
  desk.revisePlan("starter-kit", { budget: 2 });
  desk.reviseArticle("first-day", { summary: "换版时刷新的服务指南摘要" });
  const republished = desk.publish("first-day");
  assert.equal(republished.ok, true);
  assert.equal(republished.edition.issue, 3);

  const second = desk.sealReplacement("starter-kit");
  assert.equal(second.ok, true, second.review.blockers.map(b => b.reasons).join("；"));
  assert.equal(desk.state.shipments.length, 2);

  const next = desk.state.shipments[1];
  // 保存的是完整新交付清单：全部去处仍在，全包占用不变。
  assert.equal(next.used, 6);
  assert.equal(next.items.length, 4);
  assert.deepEqual(destinationKeys(next), [
    "delivery#hours", "delivery#index", "welcome#start", "welcome#terms",
  ]);
  // 额度判断只看本次实际新增占用。
  assert.equal(next.addedUsed, 0);
  assert.equal(next.carriedUsed, 6);
  assert.equal(next.reuseBasis, 1);
  assert.equal(next.replacement.applicable, true);
  assert.equal(next.replacement.reason, "applied");
  assert.equal(next.replacement.basisSerial, 1);
  assert.equal(next.replacement.budget, 2);
  assert.deepEqual(next.replacement.rows.map(row => row.status), [
    "carried", "carried", "carried", "carried",
  ]);
  assert.ok(next.replacement.rows.every(row => row.addedUnits === 0));
  // 新清单的来源已经是刷新后的签发号，而沿用依据仍是交付 1。
  const indexItem = next.items.find(item => item.key === "delivery#index");
  const refreshedOrigin = indexItem.origins.find(origin => origin.article === "first-day");
  assert.equal(refreshedOrigin.issue, 3);
  assert.equal(indexItem.origins.find(o => o.article === "front-desk").issue, 2);
  const basisRow = next.replacement.rows.find(row => row.key === "delivery#index");
  assert.equal(basisRow.basisSerial, 1);
  assert.equal(basisRow.previousUnits, 2);
  assert.equal(basisRow.units, 2);

  // 下载清单仍列出全部去处，并说明新占用与沿用所据。
  const manifest = shipmentManifest(next);
  assert.equal(manifest.units, 6);
  assert.equal(manifest.addedUnits, 0);
  assert.equal(manifest.documents.length, 4);
  assert.deepEqual(manifest.documents.map(doc => doc.page + "#" + (doc.section ?? "")), [
    "welcome#start", "delivery#index", "delivery#hours", "welcome#terms",
  ]);
  assert.equal(manifest.versionReplacement.basisDelivery, 1);
  assert.equal(manifest.versionReplacement.newOccupancy, 0);
  assert.equal(manifest.versionReplacement.carriedOccupancy, 6);
  assert.ok(manifest.versionReplacement.items.every(row => row.addedUnits === 0));

  // 历史清单保持不变；新记录可完整往返序列化。
  assert.deepEqual(shipmentManifest(desk.state.shipments[0]), originalManifest);
  const restored = readWorkspace(JSON.parse(JSON.stringify(desk.state)));
  assert.equal(restored.shipments.length, 2);
  assert.equal(restored.shipments[1].replacement.addedUsed, 0);
  assert.equal(restored.shipments[1].replacement.basisSerial, 1);

  // 流水说明包含新占用与沿用依据。
  const sealEvents = desk.state.events.filter(event => event.action === "封包");
  assert.match(sealEvents.at(-1).detail, /本次新增占用 0/);
  assert.match(sealEvents.at(-1).detail, /依据交付号 1/);
});

test("same destination occupancy increase counts only the increased part", () => {
  const raw = structuredClone(initial);
  raw.catalog.routes.find(route => route.id === "delivery")
    .sections.find(section => section.id === "index").units = 2;
  const desk = new DeskSession(raw);
  publishedPair(desk);
  const first = desk.seal("starter-kit");
  assert.equal(first.ok, true);

  // 登记册把同一去处 delivery#index 的占用从 2 调到 5。
  desk.state.catalog.routes.find(route => route.id === "delivery")
    .sections.find(section => section.id === "index").units = 5;
  desk.restore(JSON.stringify(desk.state));

  const second = desk.seal("starter-kit");
  assert.equal(second.ok, true, second.review.blockers.map(b => b.reasons).join("；"));
  const next = desk.state.shipments[1];
  const row = next.replacement.rows.find(item => item.key === "delivery#index");
  assert.equal(row.status, "increased");
  assert.equal(row.previousUnits, 2);
  assert.equal(row.units, 5);
  assert.equal(row.delta, 3);
  assert.equal(row.addedUnits, 3);
  // 其余三个去处占用不变，全部沿用。
  assert.equal(next.replacement.addedUsed, 3);
  assert.equal(next.replacement.carriedUsed, next.used - 3);
  assert.equal(next.used, 9);
  // 额度 6：按全包 9 会超额，按新增 3 可封包。
  assert.equal(second.review.sealable, true);
  assert.equal(second.review.replacement.excess, 0);
});

test("a occupancy decrease never offsets new occupancy at other destinations", () => {
  const raw = structuredClone(initial);
  raw.plans.find(plan => plan.id === "starter-kit").budget = 20;
  raw.catalog.routes.find(route => route.id === "delivery")
    .sections.find(section => section.id === "index").units = 5;
  const desk = new DeskSession(raw);
  publishedPair(desk);
  const first = desk.seal("starter-kit");
  assert.equal(first.ok, true);
  assert.equal(first.shipment.used, 9);

  // 同一去处占用减少 5 -> 2。
  desk.state.catalog.routes.find(route => route.id === "delivery")
    .sections.find(section => section.id === "index").units = 2;
  desk.restore(JSON.stringify(desk.state));
  // 新版文章增加一个全新去处 service-log#find（占用 2）。
  desk.saveCitation("first-day", {
    id: "new-log",
    label: "服务记录说明",
    required: true,
    link: { kind: "route", key: "service-log", section: "find" },
  });
  assert.equal(desk.publish("first-day").ok, true);

  const second = desk.seal("starter-kit");
  assert.equal(second.ok, true, second.review.blockers.map(b => b.reasons).join("；"));
  const next = desk.state.shipments[1];
  const decreased = next.replacement.rows.find(row => row.key === "delivery#index");
  const brandNew = next.replacement.rows.find(row => row.key === "service-log#find");
  assert.equal(decreased.status, "decreased");
  assert.equal(decreased.delta, -3);
  assert.equal(decreased.addedUnits, 0, "减少的 3 不能抵扣任何新增");
  assert.equal(brandNew.status, "new");
  assert.equal(brandNew.addedUnits, 2);
  assert.equal(next.replacement.addedUsed, 2);
  assert.equal(next.used, 8);
  // 完整清单仍包含五个去处。
  assert.equal(next.items.length, 5);
  assert.ok(next.items.some(item => item.key === "service-log#find"));
});

test("cross-scope previous delivery is rejected as the reuse basis", () => {
  const desk = session();
  publishedPair(desk);
  assert.equal(desk.seal("starter-kit").ok, true);

  // 编排单改发给另一批读者（内部范围），同时把额度压到低于全包占用。
  desk.revisePlan("starter-kit", { scope: STAFF, budget: 2 });
  const result = desk.seal("starter-kit");
  assert.equal(result.ok, false);
  assert.deepEqual(result.review.blockers.at(-1).reasons, ["over-budget"]);
  assert.equal(result.review.replacement.applicable, false);
  assert.equal(result.review.replacement.reason, "scope-mismatch");
  assert.equal(result.review.replacement.basisSerial, 1);
  assert.equal(result.addedUsed, 6, "另一读者范围的前版不能降低新增占用");
  assert.equal(desk.state.shipments.length, 1, "失败的换版不保存交付单");

  // 仅改范围、额度仍够时，换版可以成功，但核算明确记录未沿用。
  const desk2 = session();
  publishedPair(desk2);
  desk2.seal("starter-kit");
  desk2.revisePlan("starter-kit", { scope: STAFF });
  const swapped = desk2.seal("starter-kit");
  assert.equal(swapped.ok, true, swapped.detail);
  const record = desk2.state.shipments[1];
  assert.equal(record.replacement.applicable, false);
  assert.equal(record.replacement.reason, "scope-mismatch");
  assert.equal(record.replacement.basisSerial, 1);
  assert.equal(record.addedUsed, 6);
  assert.equal(shipmentManifest(record).versionReplacement.reason, "scope-mismatch");
});

test("deliveries of other plans or other scopes never become the previous version", () => {
  const desk = session();
  desk.publish("night-duty");
  const night = desk.seal("night-kit");
  assert.equal(night.ok, true, night.detail);
  assert.equal(night.shipment.serial, 1);

  publishedPair(desk);
  const starter = desk.seal("starter-kit");
  assert.equal(starter.ok, true);
  assert.equal(starter.shipment.serial, 2);
  assert.equal(starter.shipment.replacement, null, "night-kit 是另一编排单的前版");
  assert.equal(starter.shipment.addedUsed, 6);

  // 纯核算层：即使存在同范围的其他编排单交付，也不能作为本单前版。
  const otherPlanShipment = {
    serial: 7, plan: "reader-kit", scope: PUBLIC,
    items: [{
      key: "welcome#start",
      destination: { kind: "route", key: "welcome", section: "start" },
      title: "入门导览 / 开始使用", units: 2, origins: [],
    }],
  };
  const current = [{
    key: "welcome#start",
    destination: { kind: "route", key: "welcome", section: "start" },
    title: "入门导览 / 开始使用", units: 2, origins: [],
  }];
  const analysis = evaluateReplacement(current, {
    shipments: [otherPlanShipment], planId: "starter-kit", scope: PUBLIC, budget: 6,
  });
  assert.equal(analysis.applicable, false);
  assert.equal(analysis.reason, "first-delivery");
  assert.equal(analysis.addedUsed, 2);
  assert.equal(sameScope(PUBLIC, { reader: "public", areas: ["service", "manual"] }), true,
    "分区顺序不同不影响同范围判断");
  assert.equal(sameScope(PUBLIC, STAFF), false);
});

test("the incremental rule is a pure key-wise non-negative delta", () => {
  const previous = [
    { key: "same", destination: { kind: "route", key: "same", section: null }, title: "同", units: 4, origins: [] },
    { key: "up", destination: { kind: "route", key: "up", section: null }, title: "增", units: 2, origins: [] },
    { key: "down", destination: { kind: "route", key: "down", section: null }, title: "减", units: 9, origins: [] },
    { key: "gone", destination: { kind: "route", key: "gone", section: null }, title: "撤", units: 3, origins: [] },
  ];
  const current = [
    { key: "same", destination: { kind: "route", key: "same", section: null }, title: "同", units: 4, origins: [] },
    { key: "up", destination: { kind: "route", key: "up", section: null }, title: "增", units: 7, origins: [] },
    { key: "down", destination: { kind: "route", key: "down", section: null }, title: "减", units: 1, origins: [] },
    { key: "fresh", destination: { kind: "route", key: "fresh", section: null }, title: "新", units: 5, origins: [] },
  ];
  const diff = compareOccupancy(current, previous, 11);
  const byKey = new Map(diff.rows.map(row => [row.key, row]));
  assert.equal(byKey.get("same").status, "carried");
  assert.equal(byKey.get("same").addedUnits, 0);
  assert.equal(byKey.get("up").status, "increased");
  assert.equal(byKey.get("up").addedUnits, 5);
  assert.equal(byKey.get("down").status, "decreased");
  assert.equal(byKey.get("down").addedUnits, 0);
  assert.equal(byKey.get("fresh").status, "new");
  assert.equal(byKey.get("fresh").addedUnits, 5);
  assert.equal(diff.addedUsed, 10, "5 (increase) + 5 (new); decrease and withdrawal never offset");
  assert.deepEqual(diff.removed.map(row => row.key), ["gone"]);
  assert.ok(diff.rows.every(row => row.basisSerial === (row.status === "new" ? null : 11)));
});

test("the over-budget gate uses incremental occupancy for a valid reuse basis", () => {
  const desk = session();
  publishedPair(desk);
  const first = desk.seal("starter-kit");
  assert.equal(first.ok, true);

  // 登记册把 delivery#index 占用 2 -> 5：同去处增加 3。
  const catalogRaw = structuredClone(desk.state.catalog);
  catalogRaw.routes.find(route => route.id === "delivery")
    .sections.find(section => section.id === "index").units = 5;
  const catalog = new Catalog(catalogRaw);
  const plan = structuredClone(desk.state.plans.find(row => row.id === "starter-kit"));

  // 额度 2：新增 3 超过额度 -> 按新增口径拦截（全包 9 同样超额，但阻断依据是新增差额）。
  plan.budget = 2;
  const blocked = sealPacket(catalog, plan, desk.state.editions, desk.state.shipments);
  assert.equal(blocked.ok, false);
  assert.deepEqual(blocked.review.blockers.at(-1).reasons, ["over-budget"]);
  assert.equal(blocked.review.replacement.applicable, true);
  assert.equal(blocked.review.replacement.addedUsed, 3);
  assert.equal(blocked.review.replacement.excess, 1);
  assert.equal(blocked.shipment, null);
  assert.equal(desk.state.shipments.length, 1);

  // 额度 3：新增差额正好等于额度 -> 换版封包成功，保存完整清单（全包 9）与核算。
  plan.budget = 3;
  const passed = sealPacket(catalog, plan, desk.state.editions, desk.state.shipments);
  assert.equal(passed.ok, true, passed.review.blockers.map(b => b.reasons).join("；"));
  assert.equal(passed.shipment.budget, 3);
  assert.equal(passed.shipment.used, 9);
  assert.equal(passed.addedUsed, 3);
  assert.equal(passed.shipment.replacement.basisSerial, 1);
});

test("tampering the reuse basis is refused by workspace validation", () => {
  const desk = session();
  publishedPair(desk);
  desk.seal("starter-kit");
  desk.revisePlan("starter-kit", { budget: 2 });
  desk.reviseArticle("first-day", { summary: "再刷新一次" });
  desk.publish("first-day");
  desk.seal("starter-kit");
  const raw = structuredClone(desk.state);
  raw.shipments[1].replacement.basisSerial = 999;
  assert.throws(() => readWorkspace(raw), /沿用依据/);
});
