// The OpenAPI 3.1 description of the REST API v1 (contracts §115.11), generated from the resource
// table (`api-resources.ts`) and the engine's Zod schemas — the very objects the router parses
// requests with (`api-bodies.ts`) — through Zod 4's `toJSONSchema` (JSON Schema 2020-12, which is
// OpenAPI 3.1's dialect). Enums and limits come only from those schemas; nothing is typed twice.
//
// `buildOpenApi(version)` is pure and deterministic: the same table and version give the same
// document, key for key. `GET /api/v1/openapi.json` serves it without a token (it holds no plant
// data; tools import it by URL), built once per process.

import {
  API_TOKEN_SCOPES,
  payloadSchema,
  RoleSchema,
  type SyncedEntityName,
  UlidSchema,
  UnixMsSchema,
  z,
} from "@lkup/schema";
import type { Hono } from "hono";
import { bodySchemas, createBodyName, FILTER_VALUES_MAX, filterValueSchema } from "./api-bodies.ts";
import { API_ERRORS, type ApiEnv, type ApiErrorCode } from "./api-http.ts";
import { IDEMPOTENCY_KEY_MAX } from "./api-idempotency.ts";
import { LIST_LIMIT_DEFAULT, LIST_LIMIT_MAX, LIST_SCAN_MAX, SEARCH_MAX } from "./api-read.ts";
import { API_RESOURCES, type ApiResource, isAppendOnly, siteColumnOf } from "./api-resources.ts";

type Schema = Record<string, unknown>;

const TARGET = "draft-2020-12" as const;
const JSON_TYPE = "application/json";

/**
 * A Zod schema as the document carries it: JSON Schema 2020-12 without `$schema` and `$id`. Also the
 * input schema of the MCP tools (contracts §123.6): derived from the Zod object, never hand-written.
 */
export function jsonSchemaOf(schema: z.ZodType, io: "input" | "output"): Schema {
  const {
    $schema: _schema,
    $id: _id,
    ...rest
  } = z.toJSONSchema(schema, {
    target: TARGET,
    io,
  }) as Schema;
  return rest;
}

const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const param = (name: string): Schema => ({ $ref: `#/components/parameters/${name}` });
const failure = (status: number): Schema => ({ $ref: `#/components/responses/Error${status}` });

/** The statuses of the error table (contracts §115.10) and the codes each can carry. */
const ERROR_CODES: Readonly<Record<number, readonly ApiErrorCode[]>> = {
  400: ["invalid", "invalid_query", "invalid_cursor"],
  401: ["invalid_token"],
  403: ["read_only_token", "forbidden"],
  404: ["not_found"],
  409: [
    "rejected",
    "record_deleted",
    "transition_not_allowed",
    "sync_token_expired",
    "idempotency_in_progress",
  ],
  413: ["too_large"],
  415: ["unsupported_media_type"],
  422: ["idempotency_key_reused"],
  429: ["rate_limited", "too_many_attempts"],
  500: ["internal_error"],
  503: ["restoring"],
};

/** What every route behind the token can answer besides its own statuses. */
const ALWAYS = [401, 429, 500, 503] as const;
/** The document's own route: no token to refuse and no limit to hit, but a restore and a fault. */
const ALWAYS_OPEN = [500, 503] as const;

const INFO_DESCRIPTION = [
  "The REST API of LineKeeper Up: other programs read and write the plant's records with a token.",
  "",
  "**Authentication.** `Authorization: Bearer lkup_…` — a token made by an admin in Settings → API.",
  "It acts as one person, with that person's roles and sites: it reads what that person reads and",
  "writes what that person may write, through the same checks as the app. Only this header counts",
  "(never a query parameter, a cookie or the body). A `read` token may only read.",
  "",
  "**Records.** Ids are ULIDs; times are Unix milliseconds. A record is what the server holds, the",
  "fields as stored. Numbers (`WO-12`, `A-0042`) are given by the server.",
  "",
  "**Lists** are paged by `cursor` and carry a `sync_token`: pass it as `changed_since` next time to",
  "get what changed after it, deleted records included. A list may be filtered by columns",
  "(`?status=open,on_hold`: any of up to 20 values), searched (`?q=`, case-insensitive) and read",
  "newest first (`?order=desc`, not with `changed_since`). A filtered or searched page walks a bounded",
  `number of records (${LIST_SCAN_MAX}): it may hold fewer than \`limit\` records, even none, while`,
  "`next_cursor` is not null — keep following the cursor until it is null.",
  "",
  "**Writes.** `POST` creates, `PATCH` changes the fields it names (a `PATCH` is last-writer-wins",
  "per field), a work order's status moves only through `POST /work-orders/{id}/status`. Send",
  "`Idempotency-Key` on a `POST` or `PATCH` to make a retry safe: the same key with the same body",
  "answers the first outcome with `Idempotent-Replayed: true`, another body is `422`. Keys are kept",
  "24 hours. Without the header a retried `POST` makes a second record.",
  "",
  "**Errors** are `{ error, message, detail? }`; `error` is a stable code.",
].join("\n");

// ----- the components ----------------------------------------------------------------------------

/** The record of a resource: the Insert schema's properties, plus what the server keeps beside them. */
function recordSchema(
  resource: ApiResource,
  entity = resource.entity,
  numbered = resource.numbered,
) {
  const append = isAppendOnly(resource) && entity === resource.entity;
  const source = payloadSchema(entity as SyncedEntityName, append ? "append" : "create");
  if (!source) throw new Error(`no payload schema for ${entity}`);
  const full = jsonSchemaOf(source, "output");
  const properties: Schema = { ...(full.properties as Schema) };
  if (numbered === "number") properties.number = { type: "string" };
  if (append) {
    properties.retracted_by = jsonSchemaOf(UlidSchema.nullable(), "output");
  } else {
    properties.deleted_at = jsonSchemaOf(UnixMsSchema.nullable(), "output");
    properties.deleted_by = jsonSchemaOf(UlidSchema.nullable(), "output");
  }
  const out: Schema = {
    type: "object",
    properties,
    required: ["id"],
    // a row may carry `_extra` and the columns of a newer server
    additionalProperties: true,
  };
  return out;
}

const MeSchema = z.object({
  person: z.object({ id: UlidSchema, name: z.string(), email: z.string().nullable() }),
  role: RoleSchema,
  site_ids: z.array(UlidSchema),
  site_roles: z.record(z.string(), RoleSchema),
  token: z.object({
    id: UlidSchema,
    name: z.string(),
    scope: z.enum(API_TOKEN_SCOPES),
    expires_at: UnixMsSchema.nullable(),
  }),
});

const ErrorSchema = z.object({
  error: z.enum(Object.keys(API_ERRORS) as [ApiErrorCode, ...ApiErrorCode[]]),
  message: z.string(),
  detail: z.record(z.string(), z.unknown()).optional(),
});

function schemasOf(resources: readonly ApiResource[]): Schema {
  const out: Schema = {};
  for (const resource of resources) {
    const record = recordSchema(resource);
    if (resource.lines) {
      (record.properties as Schema).lines = {
        type: "array",
        items: ref(`${resource.schemaName}Line`),
      };
      out[resource.schemaName] = record;
      out[`${resource.schemaName}Line`] = recordSchema(resource, resource.lines.entity, undefined);
    } else {
      out[resource.schemaName] = record;
    }
  }
  for (const body of bodySchemas(resources)) out[body.name] = jsonSchemaOf(body.schema, "input");
  out.Me = jsonSchemaOf(MeSchema, "output");
  out.Error = jsonSchemaOf(ErrorSchema, "output");
  out.ListEnvelope = {
    type: "object",
    required: ["data", "next_cursor", "sync_token"],
    properties: {
      data: { type: "array", items: { type: "object", additionalProperties: true } },
      next_cursor: {
        type: ["string", "null"],
        description: "Pass it as `cursor` for the next page; null on the last page.",
      },
      sync_token: {
        type: "string",
        description:
          "The server's position when the listing was read: pass it as `changed_since` next time.",
      },
    },
  };
  return out;
}

const parametersObject = (): Schema => ({
  Id: {
    name: "id",
    in: "path",
    required: true,
    description: "The record's id (a ULID).",
    schema: jsonSchemaOf(UlidSchema, "input"),
  },
  Limit: {
    name: "limit",
    in: "query",
    required: false,
    description: "Records per page.",
    schema: { type: "integer", minimum: 1, maximum: LIST_LIMIT_MAX, default: LIST_LIMIT_DEFAULT },
  },
  Cursor: {
    name: "cursor",
    in: "query",
    required: false,
    description:
      "The `next_cursor` of the previous page of the same request, for the same token's person. It is opaque: do not read or build one; one that does not open is `invalid_cursor`.",
    schema: { type: "string" },
  },
  SiteId: {
    name: "site_id",
    in: "query",
    required: false,
    description:
      "Only the records of this site (and, for parts and vendors, the organization-wide ones).",
    schema: jsonSchemaOf(UlidSchema, "input"),
  },
  IncludeDeleted: {
    name: "include_deleted",
    in: "query",
    required: false,
    description: "Soft-deleted records too. Append-only lists always hold every row.",
    schema: { type: "string", enum: ["true", "false"], default: "false" },
  },
  Q: {
    name: "q",
    in: "query",
    required: false,
    description:
      "Only the records whose text columns (see the operation) contain this text, case-insensitive.",
    schema: { type: "string", minLength: 1, maxLength: SEARCH_MAX },
  },
  Order: {
    name: "order",
    in: "query",
    required: false,
    description:
      "`desc` lists the newest ids first. Not with `changed_since`. The cursor of a descending listing is for that listing only.",
    schema: { type: "string", enum: ["asc", "desc"], default: "asc" },
  },
  ChangedSince: {
    name: "changed_since",
    in: "query",
    required: false,
    description:
      "The `sync_token` of an earlier listing: the records changed after it, deleted ones included.",
    schema: { type: "string" },
  },
  IdempotencyKey: {
    name: "Idempotency-Key",
    in: "header",
    required: false,
    description:
      "Makes a retry safe: the same key with the same request answers the first outcome again. Kept 24 hours.",
    schema: { type: "string", minLength: 1, maxLength: IDEMPOTENCY_KEY_MAX },
  },
});

function responsesObject(): Schema {
  const out: Schema = {};
  for (const [status, codes] of Object.entries(ERROR_CODES)) {
    const lines = codes.map((code) => `- \`${code}\`: ${API_ERRORS[code]}`);
    const response: Schema = {
      description: `Error ${status}.\n\n${lines.join("\n")}`,
      content: { [JSON_TYPE]: { schema: ref("Error") } },
    };
    if (status === "429") {
      response.headers = {
        "Retry-After": { description: "Seconds to wait.", schema: { type: "integer" } },
      };
    }
    out[`Error${status}`] = response;
  }
  return out;
}

// ----- the paths ---------------------------------------------------------------------------------

const camel = (path: string): string =>
  path
    .split("-")
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join("");

const dataOf = (schema: Schema): Schema => ({
  type: "object",
  required: ["data"],
  properties: { data: schema },
});

interface OperationInput {
  operationId: string;
  tag: string;
  summary: string;
  description?: string;
  parameters?: Schema[];
  requestBody?: Schema;
  success: Record<string, Schema>;
  errors: readonly number[];
  security?: Schema[];
}

function operation(input: OperationInput): Schema {
  const responses: Schema = { ...input.success };
  const always = input.security?.length === 0 ? ALWAYS_OPEN : ALWAYS;
  for (const status of [...input.errors, ...always].sort((a, b) => a - b)) {
    responses[String(status)] = failure(status);
  }
  const out: Schema = {
    operationId: input.operationId,
    tags: [input.tag],
    summary: input.summary,
  };
  if (input.description) out.description = input.description;
  if (input.parameters && input.parameters.length > 0) out.parameters = input.parameters;
  if (input.requestBody) out.requestBody = input.requestBody;
  if (input.security) out.security = input.security;
  out.responses = responses;
  return out;
}

const body = (name: string): Schema => ({
  required: true,
  content: { [JSON_TYPE]: { schema: ref(name) } },
});

const KEYED_HEADERS: Schema = {
  "Idempotent-Replayed": {
    description:
      "`true` when this answer is the stored outcome of an earlier request with the same key.",
    schema: { type: "string", enum: ["true"] },
  },
};

function resourcePaths(resource: ApiResource): Schema {
  const name = resource.schemaName;
  const plural = camel(resource.path);
  const record = ref(name);
  const paths: Schema = {};
  const listParameters: Schema[] = [param("Limit"), param("Cursor")];
  if (siteColumnOf(resource) !== null) listParameters.push(param("SiteId"));
  listParameters.push(param("IncludeDeleted"), param("ChangedSince"));
  if (resource.search) listParameters.push(param("Q"));
  listParameters.push(param("Order"));
  for (const column of resource.filters ?? []) {
    listParameters.push({
      name: column,
      in: "query",
      required: false,
      description: `Only the records whose \`${column}\` is one of these values (comma-separated, 1–${FILTER_VALUES_MAX}).`,
      style: "form",
      explode: false,
      schema: {
        type: "array",
        minItems: 1,
        maxItems: FILTER_VALUES_MAX,
        items: jsonSchemaOf(filterValueSchema(resource, column), "input"),
      },
    });
  }
  const searchNote = resource.search
    ? ` \`q\` looks in ${resource.search.map((c) => `\`${c}\``).join(", ")}.`
    : "";
  const moneyNote = resource.money
    ? " Money all through: only the sites where the token's person sees costs are listed."
    : "";

  const fills = resource.fills ? `\n\n${resource.fills}` : "";
  const keyed = [param("IdempotencyKey")];

  paths[`/${resource.path}`] = {
    get: operation({
      operationId: `list${plural}`,
      tag: resource.path,
      summary: `List ${resource.path}`,
      description: `The records the token's person may read, by id, in pages. Pass the \`sync_token\` of a listing as \`changed_since\` next time to get only what changed.${searchNote}${moneyNote}${
        resource.filters || resource.search
          ? " A filtered or searched page may hold fewer than `limit` records, even none, while `next_cursor` is not null."
          : ""
      }`,
      parameters: listParameters,
      success: {
        "200": {
          description: "A page of records.",
          content: {
            [JSON_TYPE]: {
              schema: {
                allOf: [
                  ref("ListEnvelope"),
                  {
                    type: "object",
                    properties: { data: { type: "array", items: record } },
                  },
                ],
              },
            },
          },
        },
      },
      errors: [400, 409],
    }),
    ...(resource.create
      ? {
          post: operation({
            operationId: `create${name}`,
            tag: resource.path,
            summary: resource.lines ? `Create a draft ${name} with its lines` : `Create a ${name}`,
            description: `Creates the record with the writes of the token's person (the same checks as the app).${fills}`,
            parameters: keyed,
            requestBody: body(createBodyName(resource)),
            success: {
              "201": {
                description: "The record, read back.",
                headers: {
                  Location: { description: "The record's address.", schema: { type: "string" } },
                  ...KEYED_HEADERS,
                },
                content: { [JSON_TYPE]: { schema: dataOf(record) } },
              },
            },
            errors: [400, 403, 409, 413, 415, 422],
          }),
        }
      : {}),
  };

  paths[`/${resource.path}/{id}`] = {
    parameters: [param("Id")],
    get: operation({
      operationId: `get${name}`,
      tag: resource.path,
      summary: `Get a ${name}`,
      parameters: [param("IncludeDeleted")],
      success: {
        "200": {
          description: "The record (a deleted one too, with `deleted_at`).",
          content: { [JSON_TYPE]: { schema: dataOf(record) } },
        },
      },
      errors: [400, 404],
    }),
    ...(resource.patch
      ? {
          patch: operation({
            operationId: `patch${name}`,
            tag: resource.path,
            summary: `Change a ${name}`,
            description:
              "Writes the fields that differ from the record, per field (last writer wins). `null` clears a nullable field, an absent key leaves it. Nothing to write is a `200` with the record.",
            parameters: keyed,
            requestBody: body(`${name}Patch`),
            success: {
              "200": {
                description: "The record, read back.",
                headers: KEYED_HEADERS,
                content: { [JSON_TYPE]: { schema: dataOf(record) } },
              },
            },
            errors: [400, 403, 404, 409, 413, 415, 422],
          }),
        }
      : {}),
  };

  if (resource.verbs.includes("status")) {
    paths[`/${resource.path}/{id}/status`] = {
      parameters: [param("Id")],
      post: operation({
        operationId: `change${name}Status`,
        tag: resource.path,
        summary: `Move a ${name} to another status`,
        description:
          "Writes the status change and its transition row as the app does. `to` must be reachable from the current status. `on_hold` needs `hold_reason`; the Done fields belong to `done` only.",
        parameters: keyed,
        requestBody: body("WorkOrderStatusChange"),
        success: {
          "200": {
            description: "The record, read back.",
            headers: KEYED_HEADERS,
            content: { [JSON_TYPE]: { schema: dataOf(record) } },
          },
        },
        errors: [400, 403, 404, 409, 413, 415, 422],
      }),
    };
  }
  return paths;
}

/** The OpenAPI 3.1 document of the API v1 for the given product version. */
export function buildOpenApi(
  version: string,
  resources: readonly ApiResource[] = API_RESOURCES,
): Schema {
  const paths: Schema = {
    "/openapi.json": {
      get: operation({
        operationId: "getOpenApiDocument",
        tag: "api",
        summary: "This document",
        description: "The OpenAPI 3.1 description of the API. It needs no token.",
        success: {
          "200": {
            description: "The OpenAPI document.",
            content: { [JSON_TYPE]: { schema: { type: "object", additionalProperties: true } } },
          },
        },
        errors: [],
        security: [],
      }),
    },
    "/me": {
      get: operation({
        operationId: "getMe",
        tag: "api",
        summary: "The person and the token",
        description: "Whom the token acts for, with that person's roles, and the token itself.",
        success: {
          "200": {
            description: "The person, the role and the token.",
            content: { [JSON_TYPE]: { schema: dataOf(ref("Me")) } },
          },
        },
        errors: [],
      }),
    },
  };
  for (const resource of resources) Object.assign(paths, resourcePaths(resource));
  return {
    openapi: "3.1.0",
    info: { title: "LineKeeper Up API", version, description: INFO_DESCRIPTION },
    servers: [{ url: "/api/v1" }],
    tags: [
      { name: "api", description: "The token and this description." },
      ...resources.map((r) => ({ name: r.path })),
    ],
    security: [{ bearer: [] }],
    paths,
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
      schemas: schemasOf(resources),
      parameters: parametersObject(),
      responses: responsesObject(),
    },
  };
}

/** Mounts `GET /openapi.json` (no token: the gate lets it through) on the `/api/v1` router. */
export function registerApiOpenApi(v1: Hono<ApiEnv>, version: string): void {
  // The document is the same for the life of the process: serialized once, the string served.
  let text: string | undefined;
  v1.get("/openapi.json", (c) => {
    text ??= JSON.stringify(buildOpenApi(version));
    c.header("Cache-Control", "no-cache");
    c.header("Content-Type", "application/json");
    return c.body(text);
  });
}
