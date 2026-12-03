// Release entry point: the test runner creates an isolated database and Redis namespace.
for (const flag of ["--part6-operations", "--release"]) {
    if (!process.argv.includes(flag)) process.argv.push(flag);
}
require("./tests/phases1-5-integration");
