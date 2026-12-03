function matchesType(value, expected) {
    const types = Array.isArray(expected) ? expected : [expected];
    return types.some((type) => {
        if (type === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
        if (type === "array") return Array.isArray(value);
        if (type === "integer") {
            return typeof value === "number"
                ? Number.isSafeInteger(value)
                : typeof value === "string" && /^-?\d+$/.test(value) && Number.isSafeInteger(Number(value));
        }
        if (type === "number") {
            return typeof value === "number"
                ? Number.isFinite(value)
                : typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value));
        }
        if (type === "boolean") return typeof value === "boolean";
        return typeof value === type;
    });
}

function validateRequest(schema) {
    return (req, res, next) => {
        const issues = [];

        for (const [location, fields] of Object.entries(schema)) {
            const values = req[location] || {};
            if (values === null || typeof values !== "object" || Array.isArray(values)) {
                issues.push(`${location} must be an object`);
                continue;
            }

            for (const [field, rules] of Object.entries(fields)) {
                const value = values[field];
                if (value === undefined || value === null) {
                    if (rules.required) issues.push(`${location}.${field} is required`);
                    continue;
                }
                if (rules.type && !matchesType(value, rules.type)) {
                    issues.push(`${location}.${field} has an invalid type`);
                    continue;
                }
                if (rules.nonEmpty && typeof value === "string" && !value.trim()) {
                    issues.push(`${location}.${field} must not be empty`);
                }
                if (rules.maxLength !== undefined && typeof value === "string" && value.length > rules.maxLength) {
                    issues.push(`${location}.${field} is too long`);
                }
                if (rules.minLength !== undefined && typeof value === "string" && value.length < rules.minLength) {
                    issues.push(`${location}.${field} is too short`);
                }
                if (rules.maxItems !== undefined && Array.isArray(value) && value.length > rules.maxItems) {
                    issues.push(`${location}.${field} has too many items`);
                }
                if (rules.minItems !== undefined && Array.isArray(value) && value.length < rules.minItems) {
                    issues.push(`${location}.${field} has too few items`);
                }
                if (rules.min !== undefined && Number(value) < rules.min) {
                    issues.push(`${location}.${field} is below the allowed minimum`);
                }
                if (rules.max !== undefined && Number(value) > rules.max) {
                    issues.push(`${location}.${field} exceeds the allowed maximum`);
                }
                if (rules.pattern && typeof value === "string" && !rules.pattern.test(value)) {
                    issues.push(`${location}.${field} has an invalid format`);
                }
                if (rules.enum && !rules.enum.includes(value)) {
                    issues.push(`${location}.${field} has an unsupported value`);
                }
            }
        }

        if (issues.length) {
            const error = new Error("Request validation failed");
            error.status = 400;
            error.code = "REQUEST_VALIDATION";
            error.validationIssues = issues;
            return next(error);
        }
        return next();
    };
}

module.exports = validateRequest;
