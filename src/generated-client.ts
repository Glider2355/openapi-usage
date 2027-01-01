import { relative } from "node:path";
import {
	type ImportDeclaration,
	Node,
	type SourceFile,
	type Symbol as TsSymbol,
} from "ts-morph";
import { matchPathGlob } from "./locations.js";
import { HTTP_METHODS, type HttpMethod, type OpenAPISpec } from "./types.js";

export interface GeneratedClient {
	/**
	 * 生成した関数を読み込む元。モジュール名（"@acme/api-client"）か、"." で始まる basePath 相対のglob（"./src/api/generated"）
	 */
	modules: string[];
	/** 関数名 → "METHOD /path"。parseOperationFunctions で仕様から作る */
	operations: Map<string, string>;
}

export interface FunctionUsage {
	/** "METHOD /path" 形式のエンドポイント */
	endpoint: string;
	line: number;
}

function toCamelCase(operationId: string): string {
	const joined = operationId
		.split(/[^A-Za-z0-9_$]+/)
		.filter((word) => word !== "")
		.map((word, index) =>
			index === 0 ? word : word[0].toUpperCase() + word.slice(1),
		)
		.join("");
	return joined.charAt(0).toLowerCase() + joined.slice(1);
}

/**
 * OpenAPI仕様の operationId から、生成クライアントの関数名とエンドポイントの対応を作る
 * 生成ツールは operationId を camelCase に直して関数名にするので、元の名前と直した名前の両方を引けるようにする
 * @param spec - パース済みのOpenAPI仕様オブジェクト
 * @returns 関数名 → エンドポイントキー（"GET /users"形式）のMap。operationId の無い操作は入らない
 */
export function parseOperationFunctions(
	spec: OpenAPISpec,
): Map<string, string> {
	const operations = new Map<string, string>();

	for (const [path, item] of Object.entries(spec.paths)) {
		for (const [method, operation] of Object.entries(item)) {
			const upperMethod = method.toUpperCase();
			if (!HTTP_METHODS.includes(upperMethod as HttpMethod)) continue;

			const { operationId } = operation as { operationId?: string };
			if (!operationId) continue;

			const endpoint = `${upperMethod} ${path}`;
			operations.set(operationId, endpoint);
			operations.set(toCamelCase(operationId), endpoint);
		}
	}

	return operations;
}

function isGeneratedModule(
	declaration: ImportDeclaration,
	modules: string[],
	basePath: string,
): boolean {
	const specifier = declaration.getModuleSpecifierValue();
	return modules.some((module) => {
		if (!module.startsWith(".")) return module === specifier;

		const imported = declaration.getModuleSpecifierSourceFile();
		return (
			imported !== undefined &&
			matchPathGlob(relative(basePath, imported.getFilePath()), module)
		);
	});
}

interface ImportedFunctions {
	/** 読み込んだ関数 → エンドポイント（別名のimportも、読み込んだ先の名前で引く） */
	functions: Map<TsSymbol, string>;
	/** `import * as api` の api */
	namespaces: Set<TsSymbol>;
}

function collectImportedFunctions(
	sourceFile: SourceFile,
	{ modules, operations }: GeneratedClient,
	basePath: string,
): ImportedFunctions {
	const functions = new Map<TsSymbol, string>();
	const namespaces = new Set<TsSymbol>();

	for (const declaration of sourceFile.getImportDeclarations()) {
		if (declaration.isTypeOnly()) continue;
		if (!isGeneratedModule(declaration, modules, basePath)) continue;

		const namespace = declaration.getNamespaceImport()?.getSymbol();
		if (namespace) namespaces.add(namespace);

		for (const specifier of declaration.getNamedImports()) {
			const endpoint = operations.get(specifier.getName());
			if (!endpoint || specifier.isTypeOnly()) continue;

			const local = (
				specifier.getAliasNode() ?? specifier.getNameNode()
			).getSymbol();
			if (local) functions.set(local, endpoint);
		}
	}

	return { functions, namespaces };
}

/** 値として使わない位置（import・再export・型の中の typeof） */
function isOutsideValues(identifier: Node): boolean {
	const parent = identifier.getParent();
	return (
		Node.isImportSpecifier(parent) ||
		Node.isNamespaceImport(parent) ||
		Node.isExportSpecifier(parent) ||
		identifier.getFirstAncestor(Node.isTypeQuery) !== undefined
	);
}

/** 名前空間から取り出している関数名（`api.getUser`・`const { getUser } = api`） */
function namesTakenFrom(namespace: Node): string[] {
	const parent = namespace.getParent();
	if (
		Node.isPropertyAccessExpression(parent) &&
		parent.getExpression() === namespace
	) {
		return [parent.getName()];
	}
	if (Node.isVariableDeclaration(parent)) {
		const pattern = parent.getNameNode();
		if (Node.isObjectBindingPattern(pattern)) {
			return pattern
				.getElements()
				.map((element) =>
					(element.getPropertyNameNode() ?? element.getNameNode()).getText(),
				);
		}
	}
	return [];
}

/**
 * 生成した関数の使用箇所を検出する
 * 呼び出しのほか、関数を値として渡す形（`queryFn: getUser`）も使用箇所に数える
 * @param sourceFile - 解析対象のソースファイル
 * @param client - 生成クライアントのモジュールと、関数名からエンドポイントへの対応
 * @param basePath - "." で始まるモジュールのglobを解決する基準ディレクトリ
 * @returns エンドポイントと行番号の配列
 */
export function findGeneratedFunctionUsages(
	sourceFile: SourceFile,
	client: GeneratedClient,
	basePath: string,
): FunctionUsage[] {
	const { functions, namespaces } = collectImportedFunctions(
		sourceFile,
		client,
		basePath,
	);
	if (functions.size === 0 && namespaces.size === 0) return [];

	const usages: FunctionUsage[] = [];
	sourceFile.forEachDescendant((node) => {
		if (!Node.isIdentifier(node) || isOutsideValues(node)) return;

		const parent = node.getParent();
		// `{ getUser }` の getUser は、そのままだとオブジェクトの項目を指すので、値の側の変数を引く
		const symbol = Node.isShorthandPropertyAssignment(parent)
			? parent.getValueSymbol()
			: node.getSymbol();
		if (!symbol) return;

		const endpoints = namespaces.has(symbol)
			? namesTakenFrom(node).map((name) => client.operations.get(name))
			: [functions.get(symbol)];
		for (const endpoint of endpoints) {
			if (endpoint) usages.push({ endpoint, line: node.getStartLineNumber() });
		}
	});
	return usages;
}
