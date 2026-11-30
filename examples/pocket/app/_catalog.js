import schema from "../catalog.schema.json";

// Pocket uses the object, array and string rules in its bundled schema.
function validate(value, rule, path) {
  if (rule.type === "object") {
    if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) {
      throw new Error(`${path || "catalog"}: expected an object`);
    }
    const prefix = path ? `${path}.` : "";
    if (rule.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(rule.properties, key)) {
          throw new Error(`${prefix}${key.slice(0, 72)}: unknown field`);
        }
      }
    }
    for (const [key, field] of Object.entries(rule.properties)) {
      if (Object.hasOwn(value, key) || rule.required.includes(key)) {
        validate(value[key], field, `${prefix}${key}`);
      }
    }
    return;
  }

  if (rule.type === "array") {
    if (!Array.isArray(value) || value.length > rule.maxItems) {
      throw new Error(`${path}: expected an array with at most ${rule.maxItems} records`);
    }
    value.forEach((item, index) => validate(item, rule.items, `${path}[${index}]`));
    return;
  }

  if (rule.enum) {
    if (!rule.enum.includes(value)) {
      throw new Error(`${path}: expected one of ${rule.enum.join(", ")}`);
    }
    return;
  }

  const { minLength, maxLength, pattern } = rule;
  const length = typeof value === "string" && value.length <= maxLength * 2 ? [...value].length : 0;
  if (length < minLength || length > maxLength || !new RegExp(pattern, "u").test(value)) {
    throw new Error(`${path}: expected ${minLength}–${maxLength} characters with non-whitespace text`);
  }
}

export function validateCatalog(value) {
  validate(value, schema, "");
  return value;
}

export function filterRecords(records, query, category) {
  const words = query.trim().toLowerCase().split(/\s+/);
  return records.filter((record) => {
    if (category && record.category !== category) return false;
    const text = `${record.name} ${record.category} ${record.description}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}
