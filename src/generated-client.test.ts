import { Project } from "ts-morph";
import { describe, expect, it } from "vitest";
import {
	findGeneratedFunctionUsages,
	parseOperationFunctions,
} from "./generated-client.js";

const operations = new Map([
	["getUser", "GET /users/{id}"],
	["listUsers", "GET /users"],
	["createUser", "POST /users"],
]);

function usagesIn(
	code: string,
	{
		modules = ["@acme/api"],
		files = {},
	}: { modules?: string[]; files?: Record<string, string> } = {},
) {
	const project = new Project({ useInMemoryFileSystem: true });
	for (const [path, content] of Object.entries(files)) {
		project.createSourceFile(path, content);
	}
	const source = project.createSourceFile("/app/src/page.ts", code);
	return findGeneratedFunctionUsages(source, { modules, operations }, "/app");
}

describe("parseOperationFunctions", () => {
	it("operationId とそれを camelCase に直した名前の、どちらからもエンドポイントを引ける", () => {
		const functions = parseOperationFunctions({
			paths: {
				"/users": {
					get: { operationId: "listUsers" },
					post: { operationId: "create-user" },
				},
				"/users/{id}": { get: { operationId: "GetUser" } },
			},
		});

		expect(functions.get("listUsers")).toBe("GET /users");
		expect(functions.get("createUser")).toBe("POST /users");
		expect(functions.get("getUser")).toBe("GET /users/{id}");
	});

	it("operationId の無い操作と、メソッドでない項目（parameters など）は入れない", () => {
		const functions = parseOperationFunctions({
			paths: {
				"/users": { get: {}, parameters: [{ operationId: "nope" }] },
			},
		});

		expect(functions.size).toBe(0);
	});
});

describe("findGeneratedFunctionUsages", () => {
	it("importした関数の呼び出しを、行番号つきで検出する", () => {
		expect(
			usagesIn(`import { getUser, listUsers } from "@acme/api";
await getUser({ id: "1" });
await listUsers();
await getUser({ id: "2" });
`),
		).toEqual([
			{ endpoint: "GET /users/{id}", line: 2 },
			{ endpoint: "GET /users", line: 3 },
			{ endpoint: "GET /users/{id}", line: 4 },
		]);
	});

	it("別名のimportを検出する", () => {
		expect(
			usagesIn(`import { getUser as fetchUser } from "@acme/api";
fetchUser({ id: "1" });
`),
		).toEqual([{ endpoint: "GET /users/{id}", line: 2 }]);
	});

	it("呼ばずに値として渡す形を検出する", () => {
		expect(
			usagesIn(`import { getUser, listUsers } from "@acme/api";
const query = { queryKey: ["users"], queryFn: listUsers };
const api = { getUser };
`),
		).toEqual([
			{ endpoint: "GET /users", line: 2 },
			{ endpoint: "GET /users/{id}", line: 3 },
		]);
	});

	it("名前空間のimportから取り出す形を検出する", () => {
		expect(
			usagesIn(`import * as api from "@acme/api";
api.getUser({ id: "1" });
const { listUsers, createUser: create } = api;
`),
		).toEqual([
			{ endpoint: "GET /users/{id}", line: 2 },
			{ endpoint: "GET /users", line: 3 },
			{ endpoint: "POST /users", line: 3 },
		]);
	});

	it("importしただけ・再exportしただけ・型としてだけ使う関数は、使用箇所に数えない", () => {
		expect(
			usagesIn(`import { getUser, listUsers } from "@acme/api";
import type { createUser } from "@acme/api";
export { listUsers };
export { createUser as make } from "@acme/api";
type User = Awaited<ReturnType<typeof getUser>>;
type Created = ReturnType<typeof createUser>;
`),
		).toEqual([]);
	});

	it("同じ名前の別の関数・引数・項目は数えない", () => {
		expect(
			usagesIn(`import { getUser } from "@acme/api";
import { listUsers } from "./local";
listUsers();
function show(getUser: () => void) {
	getUser();
}
repository.getUser();
const row = { getUser: 1 };
`),
		).toEqual([]);
	});

	it("設定していないモジュールの関数は数えない", () => {
		expect(
			usagesIn(`import { getUser } from "@acme/api/testing";
getUser({ id: "1" });
`),
		).toEqual([]);
	});

	it("相対パスのimportは、読み込み先のファイルの場所で見分ける", () => {
		const files = {
			"/app/src/api/generated/users.ts": "export const getUser = () => {};",
			"/app/src/other.ts": "export const listUsers = () => {};",
		};

		expect(
			usagesIn(
				`import { getUser } from "./api/generated/users";
import { listUsers } from "./other";
getUser();
listUsers();
`,
				{ modules: ["./src/api/generated"], files },
			),
		).toEqual([{ endpoint: "GET /users/{id}", line: 3 }]);
	});
});
