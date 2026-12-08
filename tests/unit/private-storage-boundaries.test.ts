import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error The executable repository checker is intentionally plain ESM.
import * as privateStorageBoundaries from "../../scripts/check-private-storage-boundaries.mjs";

type Source = Readonly<{ file: string; text: string }>;

const {
  checkAssetImportStorageCompositionInventory: checkInventory,
  checkPrivateStorageBoundaries: checkFile,
  isPrivateStorageInventorySource: isInventorySource
} = privateStorageBoundaries as unknown as Readonly<{
  checkAssetImportStorageCompositionInventory(sources: readonly Source[]): readonly string[];
  checkPrivateStorageBoundaries(file: string, text: string): readonly string[];
  isPrivateStorageInventorySource(file: string): boolean;
}>;

/** The ways one module can load another. */
const moduleForms = (name: string, path: string) => [
  `import { ${name} } from "${path}";`,
  `export { ${name} } from "${path}";`,
  `export * from "${path}";`,
  `const loaded = require("${path}");`,
  `const loaded = await import("${path}");`
];

/** Ways to reach a factory that a search for a plain import and call would miss. */
const evasiveForms = (name: string, path: string) => [
  `import create from "${path}"; create(pool);`,
  `import { ${name} } from "${path}";`,
  `import { ${name} as create } from "${path}"; create(pool);`,
  `import * as loaded from "${path}"; loaded.${name}(pool);`,
  `import * as loaded from "${path}"; const { ${name}: create } = loaded; create(pool);`,
  `import * as loaded from "${path}"; const alias = loaded; const { ${name}: create } = alias; create(pool);`,
  `export { ${name} as create } from "${path}";`,
  `export * from "${path}";`,
  `export * as loaded from "${path}";`,
  `const loaded = require("${path}"); loaded.${name}(pool);`,
  `const loaded = require("${path}"); loaded["${name}"](pool);`,
  `const loaded = require("${path}"); (loaded[(\`${name}\` satisfies string)] as Function)(pool);`,
  `const loaded = await import("${path}"); loaded[("${name}" as const)](pool);`,
  `const loaded = await import("${path}"); loaded[(\`${name}\` satisfies string)](pool);`,
  `const { ${name}: create } = require("${path}"); create(pool);`,
  `const { ${name}: create } = await import("${path}"); create(pool);`
];

const runtime = "../../runtime/src";
const database = "../../../packages/database/src";

const factoryDefinition = (file: string, name: string): Source => ({ file, text: `export function ${name}() { return {}; }` });

/** The smallest set of files that satisfies the inventory. */
const validInventory: readonly Source[] = [
  factoryDefinition("packages/database/src/durable-filesystem-repository.ts", "createPostgresDurableFilesystemRepository"),
  factoryDefinition("packages/database/src/asset-publication-repository.ts", "createPostgresAssetPublicationRepository"),
  factoryDefinition("packages/database/src/secure-storage-repository.ts", "createPostgresSecureStorageRepository"),
  factoryDefinition("packages/database/src/import-repository.ts", "createPostgresImportRepository"),
  factoryDefinition("packages/database/src/finalized-asset-delivery-repository.ts", "createPostgresFinalizedAssetDeliveryRepository"),
  factoryDefinition("packages/database/src/portable-normalized-asset-publication-repository.ts", "createPostgresPortableNormalizedAssetPublicationRepository"),
  factoryDefinition("services/runtime/src/secure-filesystem-adapter.ts", "createSecureFilesystemAdapter"),
  {
    file: "services/runtime/src/asset-import-composition.ts",
    text: `
      import { createPostgresDurableFilesystemRepository } from "../../../packages/database/src/durable-filesystem-repository.js";
      import { createPostgresAssetPublicationRepository } from "../../../packages/database/src/asset-publication-repository.js";
      import { createPostgresSecureStorageRepository } from "../../../packages/database/src/secure-storage-repository.js";
      import { createPostgresImportRepository } from "../../../packages/database/src/import-repository.js";
      import { createPostgresFinalizedAssetDeliveryRepository } from "../../../packages/database/src/finalized-asset-delivery-repository.js";
      import { createSecureFilesystemAdapter } from "./secure-filesystem-adapter.js";
      export function createAssetImportStorageComposition() {
        createPostgresDurableFilesystemRepository();
        createPostgresAssetPublicationRepository();
        createPostgresSecureStorageRepository();
        createPostgresImportRepository();
        createPostgresFinalizedAssetDeliveryRepository();
        createSecureFilesystemAdapter();
      }
      export function createAssetPublicationComposition() { return {}; }
    `
  },
  {
    file: "services/runtime/src/portable-import-export-composition.ts",
    text: `
      import { createPrivatePortableNormalizedAssetPublicationComposition } from "./portable-normalized-asset-publication-composition.js";
      export function createPortableImportExportComposition() {
        return createPrivatePortableNormalizedAssetPublicationComposition(pool, roots);
      }
    `
  },
  {
    file: "services/runtime/src/normalized-asset-publication-composition.ts",
    text: `
      import { createAssetImportStorageComposition } from "./asset-import-composition.js";
      export function createPrivateNormalizedAssetPublicationComposition() {
        return createAssetImportStorageComposition(pool, roots);
      }
    `
  },
  {
    file: "services/runtime/src/private-asset-metadata-backfill-composition.ts",
    text: `
      import { createAssetImportStorageComposition } from "./asset-import-composition.js";
      export function createPrivateAssetMetadataBackfillComposition() {
        return createAssetImportStorageComposition(pool, roots);
      }
    `
  },
  {
    file: "services/runtime/src/private-filesystem-recovery-composition.ts",
    text: `
      import { createAssetImportStorageComposition } from "./asset-import-composition.js";
      import { createPrivateNormalizedAssetPublicationComposition } from "./normalized-asset-publication-composition.js";
      import { createPrivatePortableNormalizedAssetPublicationComposition } from "./portable-normalized-asset-publication-composition.js";
      export function createPrivateFilesystemRecoveryComposition() {
        createAssetImportStorageComposition(pool, roots);
        createPrivateNormalizedAssetPublicationComposition(pool, roots);
        createPrivatePortableNormalizedAssetPublicationComposition(pool, roots);
      }
    `
  },
  {
    file: "services/runtime/src/portable-normalized-asset-publication-composition.ts",
    text: `
      import { createPostgresPortableNormalizedAssetPublicationRepository } from "../../../packages/database/src/portable-normalized-asset-publication-repository.js";
      import { createPrivateNormalizedAssetPublicationComposition } from "./normalized-asset-publication-composition.js";
      export function createPrivatePortableNormalizedAssetPublicationComposition() {
        createPostgresPortableNormalizedAssetPublicationRepository(pool);
        return createPrivateNormalizedAssetPublicationComposition(pool, roots);
      }
    `
  },
  {
    file: "services/runtime/src/illustration-asset-publication-composition.ts",
    text: `
      import { createPrivateNormalizedAssetPublicationComposition } from "./normalized-asset-publication-composition.js";
      export function createPrivateIllustrationAssetPublicationComposition() {
        return createPrivateNormalizedAssetPublicationComposition(pool, roots);
      }
    `
  },
  {
    file: "services/runtime/src/character-photo-publication-composition.ts",
    text: `
      import { createPrivateNormalizedAssetPublicationComposition } from "./normalized-asset-publication-composition.js";
      export function createPrivateCharacterPhotoPublicationComposition() {
        return createPrivateNormalizedAssetPublicationComposition(pool, roots);
      }
    `
  },
  {
    file: "services/runtime/src/api-asset-composition.ts",
    text: `
      import { createAssetImportStorageComposition } from "./asset-import-composition.js";
      export const apiAssetCompositionFactories = { createStorage: createAssetImportStorageComposition };
    `
  },
  {
    file: "services/worker/src/worker.ts",
    text: `
      import { createPrivateIllustrationAssetPublicationComposition } from "../../runtime/src/illustration-asset-publication-composition.js";
      export async function worker() {
        return createPrivateIllustrationAssetPublicationComposition(pool, roots);
      }
    `
  }
];

describe("storage factories", () => {
  const factory = { name: "createPostgresImportRepository", path: `${database}/import-repository.js` };
  const composition = { name: "createAssetImportStorageComposition", path: `${runtime}/asset-import-composition.js` };

  it("names the factory or composition that another module may not use", () => {
    for (const { name, path } of [factory, { name: "createPostgresAssetPublicationRepository", path: `${database}/asset-publication-repository.js` }]) {
      expect(checkFile("services/api/src/example.ts", `import { ${name} } from "${path}"; ${name}(pool);`))
        .toEqual([expect.stringContaining(`concrete storage factory ${name}`)]);
    }
    for (const name of [composition.name, "createAssetPublicationComposition"]) {
      expect(checkFile("services/runtime/src/main.ts", `import { ${name} } from "./asset-import-composition.js";`))
        .toEqual([expect.stringContaining("private storage composition must remain unconsumed")]);
    }
  });

  it("keeps the retired asset publisher unused by portable imports", () => {
    expect(checkFile("services/runtime/src/portable-import-export-composition.ts",
      `import { createAssetPublicationComposition } from "./asset-import-composition.js";
       export async function factory(pool, roots) { return createAssetPublicationComposition(pool, roots); }`
    )).toEqual(expect.arrayContaining([expect.stringContaining("must remain unconsumed")]));
  });

  it("rejects every way to reach a factory, in one file and in the inventory", () => {
    for (const text of evasiveForms(factory.name, factory.path)) {
      expect(checkFile("services/api/src/example.ts", text), text).not.toEqual([]);
      expect(checkInventory([...validInventory, { file: "services/api/src/example.ts", text }]), text).not.toEqual([]);
    }
  });

  it("rejects every way to reach the composition, in one file and in the inventory", () => {
    for (const text of evasiveForms(composition.name, composition.path)) {
      expect(checkFile("services/api/src/example.ts", text), text).not.toEqual([]);
      expect(checkInventory([...validInventory, { file: "services/api/src/example.ts", text }]), text)
        .toEqual(expect.arrayContaining([expect.stringContaining(`${composition.name} must be consumed directly`)]));
    }
  });

  it("requires each factory once in its definition and once, unaliased, in the composition", () => {
    expect(checkInventory([...validInventory, { file: "apps/web/public/index.html", text: "<!doctype html>" }])).toEqual([]);
    expect(checkInventory([...validInventory, {
      file: "services/worker/src/worker.ts",
      text: `import { ${factory.name} } from "${factory.path}"; ${factory.name}(pool);`
    }])).toEqual(expect.arrayContaining([expect.stringContaining(`${factory.name} must be called only once`)]));

    const aliased = validInventory.map(source => source.file === "services/runtime/src/asset-import-composition.ts"
      ? { ...source, text: source.text.replaceAll(factory.name, "createImports").replace("import { createImports }", `import { ${factory.name} as createImports }`) }
      : source);
    expect(checkInventory(aliased)).toEqual(expect.arrayContaining([expect.stringContaining(`${factory.name} must be imported directly`)]));
  });

  it("reads every JavaScript and TypeScript source outside the tests", () => {
    for (const extension of ["cjs", "js", "jsx", "mjs", "mts", "ts", "tsx"]) {
      expect(isInventorySource(`services/api/src/example.${extension}`), extension).toBe(true);
    }
    expect(isInventorySource("services/api/src/index.html")).toBe(false);
    expect(isInventorySource("tests/unit/example.tsx")).toBe(false);
  });
});

describe("modules with named consumers", () => {
  it.each([
    {
      name: "createPostgresNormalizedAssetPublicationRepository", path: `${database}/normalized-asset-publication-repository.js`,
      message: "private normalized publication repository may be consumed only by services/runtime/src/normalized-asset-publication-composition.ts",
      allowed: ["services/runtime/src/normalized-asset-publication-composition.ts"]
    },
    {
      name: "createPrivateNormalizedAssetPublicationComposition", path: `${runtime}/normalized-asset-publication-composition.js`,
      message: "normalized publication seam may be consumed only by",
      allowed: ["services/runtime/src/illustration-asset-publication-composition.ts", "services/runtime/src/portable-normalized-asset-publication-composition.ts"]
    },
    {
      name: "createPostgresIllustrationAssetPublicationRepository", path: `${database}/illustration-asset-publication-repository.js`,
      message: "private illustration publication repository may be consumed only",
      allowed: ["services/runtime/src/illustration-asset-publication-composition.ts"]
    },
    {
      name: "createPrivateIllustrationAssetPublicationComposition", path: `${runtime}/illustration-asset-publication-composition.js`,
      message: "illustration publication composition may be consumed only by services/worker/src/worker.ts",
      allowed: ["services/worker/src/worker.ts"]
    },
    {
      name: "createPrivatePortableNormalizedAssetPublicationComposition", path: `${runtime}/portable-normalized-asset-publication-composition.js`,
      message: "may be consumed only by services/runtime/src/portable-import-export-composition.ts",
      allowed: ["services/runtime/src/portable-import-export-composition.ts"]
    },
    {
      name: "createSecureFilesystemAdapter", path: "../../api/src/portable-archive-filesystem-adapter.js",
      message: "API filesystem compatibility module", allowed: []
    }
  ])("$name", ({ name, path, message, allowed }) => {
    for (const text of moduleForms(name, path)) {
      expect(checkFile("services/worker/src/replacement-publication.ts", text), text).toEqual(expect.arrayContaining([expect.stringContaining(message)]));
    }
    for (const file of allowed) {
      expect(checkFile(file, `import { ${name} } from "${file.startsWith("services/runtime/") ? path.replace(runtime, ".") : path}";`), file).toEqual([]);
    }
  });

  it("keeps the API filesystem adapter an exact re-export", () => {
    const file = "services/api/src/portable-archive-filesystem-adapter.ts";
    const reexport = `export * from "../../runtime/src/secure-filesystem-adapter.js";`;
    expect(checkFile(file, reexport)).toEqual([]);
    expect(checkFile(file, `${reexport}\nexport const extraCompatibilityAuthority = true;`)).toEqual([expect.stringContaining("must be an exact re-export")]);
  });
});

describe("private contracts", () => {
  it.each([
    ["packages/application/src/assets/index.ts", "PrivateNormalizedAssetPublicationPort", "./private-normalized-asset-publication.js"],
    ["packages/application/src/illustration/index.ts", "PrivateIllustrationAssetPublicationCoordinator", "./private-illustration-asset-publication.js"]
  ])("do not leak through %s", (file, name, path) => {
    for (const text of moduleForms(`type ${name}`, path).slice(1)) {
      expect(checkFile(file, text), text).toEqual([expect.stringContaining("must not leak through an application public barrel")]);
    }
  });

  it("are imported from the module that defines them", () => {
    expect(checkFile(
      "services/runtime/src/example.ts",
      `import type { PrivatePortableRepositoryPort } from "../../../packages/application/src/imports/index.js";`
    )).toEqual([expect.stringContaining("private storage contracts must use their defining module")]);
  });
});

describe("publication graphs", () => {
  const normalized = (text = ""): Source => ({
    file: "services/runtime/src/normalized-asset-publication-composition.ts",
    text: `${text} export function createPrivateNormalizedAssetPublicationComposition() { return {}; }`
  });
  const illustration = (text = ""): Source => ({
    file: "services/runtime/src/illustration-asset-publication-composition.ts",
    text: `
      import { createPrivateNormalizedAssetPublicationComposition } from "./normalized-asset-publication-composition.js";
      ${text}
      export function createPrivateIllustrationAssetPublicationComposition() {
        return createPrivateNormalizedAssetPublicationComposition(pool, roots);
      }
    `
  });
  const helper = (text: string): Source => ({ file: "services/runtime/src/publication-helper.ts", text });
  const illustrationGraph = (text: string) => checkInventory([illustration(`import "./publication-helper.js";`), normalized(), helper(text)]);

  it("do not let illustrations reach the API, directly or through the normalized composition", () => {
    const expected = expect.arrayContaining([expect.stringContaining("illustration publication replacement graph must not reach services/api/src")]);
    for (const text of moduleForms("createAssetService", "../../api/src/asset-service.js")) {
      expect(illustrationGraph(text), text).toEqual(expected);
    }
    for (const text of moduleForms("inspectArchive", "../../api/src/archive-io.js")) {
      expect(checkInventory([
        illustration(), normalized(`import "./publication-helper";`), helper(text),
        { file: "services/api/src/archive-io.ts", text: "export const inspectArchive = () => undefined;" }
      ]), text).toEqual(expected);
    }
  });

  it("do not let illustrations use the legacy writers", () => {
    expect(illustrationGraph(`import { completePortImageJob } from "./illustration-image-job-adapter.js";`))
      .toEqual(expect.arrayContaining([expect.stringContaining("must not reach legacy runtime module")]));
    for (const text of [
      `export function publish() { return persistTurnImage(); }`,
      `export function publish(writer: object) { return writer["persistWorldCover"](); }`,
      `export function publish(writer: object) { return writer.lockOriginalImages(); }`,
      `export function publish() { return completePortImageJob(); }`
    ]) {
      expect(illustrationGraph(text), text)
        .toEqual(expect.arrayContaining([expect.stringContaining("illustration publication replacement graph prohibits legacy writer")]));
    }
  });

  it("do not let portable imports use the legacy publisher directly", () => {
    for (const text of [
      `import { createAssetPublicationComposition } from "./asset-import-composition.js";`,
      `export function publish() { return transactionalPublisher.attachImportedAssets(); }`,
      `export function write() { return writeContentAddressed(store, hash, extension, bytes); }`,
      `export function persist() { return persistImportedImage(bytes); }`,
      `import { persistOriginalImage } from "../../api/src/asset-service.js";`
    ]) {
      expect(checkFile("services/runtime/src/portable-normalized-asset-publication-composition.ts", text), text).not.toEqual([]);
    }
  });

  it("do not let portable imports reach the API or the legacy publisher through a helper", () => {
    for (const [text, message] of [
      [`import { persistOriginalImage } from "../../api/src/asset-service.js";`, "must not reach services/api/src"],
      [`import type { PrivateCallerTransactionAssetPublisher } from "../../../packages/application/src/imports/private-portable-composition.js";`, "must not reach legacy authority"],
      [`export function publish() { return transactionalPublisher.finalizeImportedAssets(); }`, "prohibits legacy writer"],
      [`export function publish() { return persistImportedImage(); }`, "prohibits legacy writer"]
    ] as const) {
      expect(checkInventory([{
        file: "services/runtime/src/portable-normalized-asset-publication-composition.ts",
        text: `
          import { createPrivateNormalizedAssetPublicationComposition } from "./normalized-asset-publication-composition.js";
          import "./publication-helper.js";
          export function createPrivatePortableNormalizedAssetPublicationComposition() {
            return createPrivateNormalizedAssetPublicationComposition(pool, roots);
          }
        `
      }, normalized(), helper(text)]), text).toEqual(expect.arrayContaining([expect.stringContaining(message)]));
    }
  });
});

describe("portable asset writer source", () => {
  const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");

  it("uses the normalized coordinator instead of the legacy publisher", () => {
    const portable = read("services/runtime/src/portable-import-export-composition.ts");
    expect(portable).toContain("createPrivatePortableNormalizedAssetPublicationComposition");
    for (const legacy of ["createAssetPublicationComposition", "transactionalPublisher", "reserveImportedAssets", "attachImportedAssets", "finalizeImportedAssets"]) {
      expect(portable).not.toContain(legacy);
    }
  });

  it("makes the coordinator depend only on the normalized composition", () => {
    const coordinator = read("services/runtime/src/portable-normalized-asset-publication-composition.ts");
    expect(coordinator).toContain("./normalized-asset-publication-composition.js");
    expect(coordinator).not.toContain("./asset-import-composition.js");
    expect(coordinator).not.toMatch(/transactionalPublisher|writeContentAddressed|persist\w*Image/u);
  });

  it("keeps retirement recovery on the operation-to-filesystem lock order", () => {
    const repository = read("packages/database/src/portable-normalized-asset-publication-repository.ts");
    const start = repository.indexOf("const reconcileRetirementsWithDatabase");
    const lockOrder = [
      "FROM portable_import_operations operation",
      "FROM portable_import_work",
      "FROM portable_import_normalized_asset_publications",
      "FROM asset_publication_requests",
      "FROM asset_publication_identities",
      "FROM durable_filesystem_operations"
    ].map((clause) => repository.indexOf(clause, start));

    expect(start).toBeGreaterThanOrEqual(0);
    expect(lockOrder.every((index) => index >= start)).toBe(true);
    expect(lockOrder).toEqual([...lockOrder].sort((left, right) => left - right));
    expect(repository.slice(start, lockOrder.at(-1)!)).not.toContain("FOR UPDATE OF mapping,operation,work");
  });
});
