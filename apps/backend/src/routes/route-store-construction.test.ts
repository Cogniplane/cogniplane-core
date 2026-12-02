import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";

const root = path.resolve(import.meta.dirname, "../../../..");

function passesDatabasePool(argument: ts.Expression): boolean {
  if (ts.isObjectLiteralExpression(argument)) {
    return argument.properties.some((property) =>
      ts.isPropertyAssignment(property) ? passesDatabasePool(property.initializer)
        : ts.isShorthandPropertyAssignment(property) && passesDatabasePool(property.name)
    );
  }
  const name = ts.isIdentifier(argument) ? argument.text
    : ts.isPropertyAccessExpression(argument) ? argument.name.text : "";
  return /^(?:db|pool)$|(?:Db|Pool)$/.test(name);
}

function storeConstructors(file: string, code: string): string[] {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest);
  const imports = new Map<string, string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const binding of bindings.elements) {
        if (binding.propertyName) imports.set(binding.name.text, binding.propertyName.text);
      }
    }
  }
  const constructors: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isNewExpression(node)) {
      const local = node.expression.getText(source);
      const name = imports.get(local) ?? local;
      if (name.endsWith("Store") || node.arguments?.some(passesDatabasePool)) constructors.push(local);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return constructors;
}

test("recognizes stores by their imported name and services that take a database pool", () => {
  expect(storeConstructors("route.ts", `
    import { SessionStore as Sessions } from "../services/session-store.js";
    new Sessions();
    new stores.ProjectStore();
    new MembershipLookup(app.db);
    new MembershipCheck({ lookupDb: privilegedDb, appDb });
    new Date();
  `)).toEqual(["Sessions", "stores.ProjectStore", "MembershipLookup", "MembershipCheck"]);
});

test("core and overlay routes receive their stores from application startup", () => {
  const routes = globSync([
    "apps/backend/src/routes/**/*.ts",
    "apps/backend/src/services/**/*-routes.ts",
    "private/*-backend/src/routes/**/*.ts",
    "private/*-backend/src/**/*-routes.ts"
  ], { cwd: root, exclude: ["**/*.test.ts", "**/*.d.ts"] });
  expect(routes).toContain(path.join("apps/backend/src/routes", "auth-session.ts"));
  expect(routes).toContain(path.join("apps/backend/src/services/integrations/pipedream", "jira-connection-routes.ts"));
  const constructors = routes.flatMap((file) =>
    storeConstructors(file, readFileSync(path.join(root, file), "utf8")).map((name) => `${file}: new ${name}`)
  );
  expect(constructors).toEqual([]);
});
