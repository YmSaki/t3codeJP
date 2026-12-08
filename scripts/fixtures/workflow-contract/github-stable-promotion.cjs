// A manual Stable promotion from main, where the latest Nightly was published from an earlier
// commit (`b…`) than the one the run was dispatched on (`a…`).
const { context, github } = require("./github.cjs");

const nightly = "v1.3.0-nightly.20261120.5";

module.exports = {
  context,
  github: {
    ...github,
    graphql: async () => ({
      repository: {
        releases: {
          nodes: [
            {
              tagName: nightly,
              isDraft: false,
              isPrerelease: true,
              publishedAt: "2026-11-20T00:00:00Z",
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    }),
    rest: {
      ...github.rest,
      repos: {
        ...github.rest.repos,
        getCommit: async ({ ref }) => {
          if (ref !== nightly) throw new Error(`Unexpected getCommit ${ref}.`);
          return { data: { sha: "b".repeat(40) } };
        },
      },
    },
  },
};
