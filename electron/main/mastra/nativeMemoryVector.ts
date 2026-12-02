import { MastraVector } from "@mastra/core/vector";
import type {
  MemoryRecallQueryScope,
  NapiMemoryVectorBackendLike,
} from "./napiMemoryBackend.js";

function decode<T>(wire: string): T {
  return JSON.parse(wire) as T;
}

/** Main-only vector adapter. Index names are isolated to the owning project. */
export class NativeMemoryVector extends MastraVector {
  constructor(
    private readonly backend: NapiMemoryVectorBackendLike,
    private readonly projectId: string,
    // Supplied only by the closed cross-thread recall tests.
    private readonly recallScope?: Omit<MemoryRecallQueryScope, "projectId">,
  ) {
    super({ id: `native-memory-vector:${projectId}` });
  }

  private scopedIndex(indexName: string) {
    return `${this.projectId}:${indexName}`;
  }

  async createIndex(args: Parameters<MastraVector["createIndex"]>[0]) {
    return decode<Awaited<ReturnType<MastraVector["createIndex"]>>>(
      await this.backend.memoryVectorCreateIndex(
        this.scopedIndex(args.indexName),
        args.dimension,
      ),
    );
  }

  async upsert(args: Parameters<MastraVector["upsert"]>[0]) {
    const vectors = args.vectors.map((vector, index) => {
      const metadata = args.metadata?.[index] as
        | Record<string, unknown>
        | undefined;
      const messageId = metadata?.messageId ?? metadata?.message_id;
      if (typeof messageId !== "string") {
        throw new Error("Mastra vector metadata must include messageId");
      }
      const id = args.ids?.[index];
      if (!id) throw new Error("Mastra vector upsert requires ids");
      return {
        id,
        vector,
        metadata,
        messageId,
        projectId: this.projectId,
      };
    });
    return decode<Awaited<ReturnType<MastraVector["upsert"]>>>(
      await this.backend.memoryVectorUpsert(
        this.scopedIndex(args.indexName),
        vectors,
      ),
    );
  }

  async query(args: Parameters<MastraVector["query"]>[0]) {
    const filter = args.filter;
    let scope: MemoryRecallQueryScope | undefined;
    if (this.recallScope) {
      const entries = Object.entries(filter ?? {});
      if (
        entries.length !== 1 ||
        entries[0][0] !== "resource_id" ||
        entries[0][1] !== this.recallScope.resourceId
      ) {
        throw new Error("Mastra recall requires the bound resource filter");
      }
      scope = { ...this.recallScope, projectId: this.projectId };
    } else if (filter && Object.keys(filter).length > 0) {
      throw new Error("Mastra vector query filters are unsupported");
    }
    if (!args.queryVector)
      throw new Error("Mastra vector query requires queryVector");
    const index = this.scopedIndex(args.indexName);
    const topK = args.topK ?? 10;
    const wire = scope
      ? await this.backend.memoryVectorQuery(
          index,
          args.queryVector,
          topK,
          scope,
        )
      : await this.backend.memoryVectorQuery(index, args.queryVector, topK);
    return decode<Awaited<ReturnType<MastraVector["query"]>>>(wire);
  }

  async listIndexes() {
    const indexes = decode<string[]>(
      await this.backend.memoryVectorListIndexes(),
    );
    const prefix = `${this.projectId}:`;
    return indexes
      .filter((name) => name.startsWith(prefix))
      .map((name) => name.slice(prefix.length));
  }

  async describeIndex(args: Parameters<MastraVector["describeIndex"]>[0]) {
    const result = decode<Awaited<ReturnType<MastraVector["describeIndex"]>>>(
      await this.backend.memoryVectorDescribeIndex(
        this.scopedIndex(args.indexName),
      ),
    );
    return { ...result, indexName: args.indexName };
  }

  async deleteIndex(args: Parameters<MastraVector["deleteIndex"]>[0]) {
    return decode<Awaited<ReturnType<MastraVector["deleteIndex"]>>>(
      await this.backend.memoryVectorDeleteIndex(
        this.scopedIndex(args.indexName),
      ),
    );
  }

  async updateVector(args: Parameters<MastraVector["updateVector"]>[0]) {
    return decode<Awaited<ReturnType<MastraVector["updateVector"]>>>(
      await this.backend.memoryVectorUpdate(
        this.scopedIndex(args.indexName),
        args.id ??
          (() => {
            throw new Error("Mastra vector update requires id");
          })(),
        args.update.vector,
        args.update.metadata,
      ),
    );
  }

  async deleteVector(args: Parameters<MastraVector["deleteVector"]>[0]) {
    return decode<Awaited<ReturnType<MastraVector["deleteVector"]>>>(
      await this.backend.memoryVectorDelete(
        this.scopedIndex(args.indexName),
        args.id,
      ),
    );
  }

  async deleteVectors(args: Parameters<MastraVector["deleteVectors"]>[0]) {
    let request: string[] | { message_ids: string[] };
    if (
      Array.isArray(args.ids) &&
      args.ids.every((id) => typeof id === "string") &&
      args.filter === undefined
    ) {
      request = args.ids;
    } else {
      const filter = args.filter;
      const predicate =
        filter && "message_id" in filter ? filter.message_id : undefined;
      const values =
        predicate && typeof predicate === "object" && "$in" in predicate
          ? predicate.$in
          : undefined;
      if (
        args.ids !== undefined ||
        !filter ||
        Object.keys(filter).length !== 1 ||
        !predicate ||
        Object.keys(predicate).length !== 1 ||
        !Array.isArray(values) ||
        !values.every((id) => typeof id === "string")
      ) {
        throw new Error(
          "Mastra vector deletion requires ids or message_id.$in",
        );
      }
      request = { message_ids: values };
    }
    return decode<Awaited<ReturnType<MastraVector["deleteVectors"]>>>(
      await this.backend.memoryVectorDeleteMany(
        this.scopedIndex(args.indexName),
        request,
      ),
    );
  }
}
