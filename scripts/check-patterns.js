#!/usr/bin/env node
/**
 * Checks pages/patterns.json against pages/categories.json and infrastructure/workspaces.
 *
 *   node scripts/check-patterns.js
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const WORKSPACES = path.join(ROOT, "infrastructure", "workspaces");
const read = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, "pages", file), "utf8"));

const patterns = read("patterns.json");
const categoryIds = read("categories.json").map((category) => category.id);
const errors = [];

const ids = patterns.map((pattern) => pattern.id);
for (const id of new Set(ids.filter((value, index) => ids.indexOf(value) !== index))) {
  errors.push(`${id}: registered more than once`);
}
for (const { id, categories } of patterns) {
  if (!Array.isArray(categories) || categories.length === 0) {
    errors.push(`${id}: needs at least one category`);
    continue;
  }
  for (const category of categories) {
    if (!categoryIds.includes(category)) errors.push(`${id}: unknown category "${category}"`);
  }
}

// A directory without package.json holds only the diagram of a planned pattern.
const workspaces = fs
  .readdirSync(WORKSPACES)
  .filter((name) => fs.existsSync(path.join(WORKSPACES, name, "package.json")));
for (const name of workspaces) {
  if (!ids.includes(name)) errors.push(`${name}: workspace is not registered in pages/patterns.json`);
}

if (errors.length > 0) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log(`${patterns.length} patterns, ${categoryIds.length} categories, ${workspaces.length} workspaces: OK`);
