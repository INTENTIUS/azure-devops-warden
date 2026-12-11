// A policy that is code, not data: it reads the environment. Folding refuses
// it with the line; running it accepts whatever the environment said.
export default {
  orgs: {
    acme: {
      projects: {
        Platform: { previously: process.env.OLD_NAME },
      },
    },
  },
};
