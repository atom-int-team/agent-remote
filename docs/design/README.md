# Design records

These are **records of decisions**, not instructions. They say why the system is
shaped the way it is, what was tried, and what was deliberately left out. Some
describe work that is finished, some describe plans that are still plans, and
each says which it is at the top.

For what is true *today* — how to install it, configure it and use it — read the
[user documentation](../README.md). Where the two disagree, the user
documentation is the one that has to be right.

| | |
|---|---|
| [architecture.md](architecture.md) | the three components, why each is where it is, and the alternatives that were rejected |
| [installer.md](installer.md) | the two surfaces of installation, what a first-run installer should do, and an isolation audit |
| [multi-user.md](multi-user.md) | why one hub process per person rather than a multi-tenant hub |
| [agent-control-plane.md](agent-control-plane.md) | letting an agent drive other agents: the design and its phases |
| [notifications.md](notifications.md) | watches and notifications: the design and its phases |
| [files.md](files.md) | opening a file the agent names by path — built, with what the design did not settle |
| [html-previews.md](html-previews.md) | interactive, self-contained HTML inside an isolated file viewer |
| [artifacts.md](artifacts.md) | the other half: capturing plots a job writes. Designed, not built |

The wire protocols themselves are not a design record — they are reference
documentation, and they live in [../protocol.md](../protocol.md).
