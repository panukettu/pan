import type { Electroview } from "electrobun/view";

import type { Bridge, DesktopApi } from "./bridge.ts";

type Requests = ReturnType<typeof Electroview.defineRPC<Bridge>>["request"];
export const readTimeout = 30_000;
export const noDeadline = { maxRequestTime: Infinity };
const slow = { maxRequestTime: 60_000 };

function actions(request: Requests) {
  return {
    start: async (input) => request.start(input, noDeadline),
    send: async (input) => request.send(input, noDeadline),
    updateQueue: async (input) => request.updateQueue(input, noDeadline),
    answer: async (input) => request.answer(input, noDeadline),
    shell: async (input) => request.shell(input, noDeadline),
    cancelShell: async (input) => request.cancelShell(input, noDeadline),
    orchestrate: async (input) => request.orchestrate(input, noDeadline),
    configure: async (input) => request.configure(input, noDeadline),
    rename: async (input) => request.rename(input, noDeadline),
    archive: async (input) => request.archive(input, noDeadline),
    curate: async (input) => request.curate(input, noDeadline),
    enhance: async (input) => request.enhance(input, noDeadline),
    runCommand: async (input) => request.runCommand(input, noDeadline),
    release: async (input) => request.release(input, noDeadline),
    handoff: async (input) => request.handoff(input, noDeadline),
    consult: async (input) => request.consult(input, noDeadline),
    img: async (input) => request.img(input, noDeadline),
    ask: async (input) => request.ask(input, noDeadline),
    keep: async (input) => request.keep(input, noDeadline),
    discard: async (input) => request.discard(input, noDeadline),
    saveAttachment: async (input) => request.saveAttachment(input, noDeadline),
    copyText: async (input) => request.copyText(input, noDeadline),
    openLink: async (input) => request.openLink(input, noDeadline),
    reveal: async (input) => request.reveal(input, noDeadline),
    openTarget: async (input) => request.openTarget(input, noDeadline),
    classify: async (input) => request.classify(input, noDeadline),
    webSearch: async (input) => request.webSearch(input, noDeadline),
    webReader: async (input) => request.webReader(input, noDeadline),
    pruneWorktrees: async () => request.pruneWorktrees(undefined, noDeadline),
    bootstrap: async (input) => request.bootstrap(input, noDeadline),
    applyUpdate: async (input) => request.applyUpdate(input, noDeadline),
    interrupt: async (...args) => request.interrupt(args, noDeadline),
  } satisfies Partial<DesktopApi>;
}

function hostSettings(request: Requests) {
  return {
    amphetamine: async (input) =>
      request.amphetamine(input, input === undefined ? undefined : noDeadline),
    settings: async (input) =>
      request.settings(input, input === undefined ? undefined : noDeadline),
    mcpServers: async (input) =>
      request.mcpServers(input, input === undefined ? undefined : noDeadline),
    mcpOAuth: async (input) => request.mcpOAuth(input, noDeadline),
  } satisfies Partial<DesktopApi>;
}

function reviews(request: Requests) {
  return {
    review: async (input) => request.review(input, noDeadline),
    reviewVersion: async (input) => request.reviewVersion(input, slow),
    reviewPatch: async (input) => request.reviewPatch(input),
    githubAccounts: async () => request.githubAccounts(undefined, slow),
    switchGitHub: async (input) => request.switchGitHub(input, noDeadline),
    pullRequests: async (input) => request.pullRequests(input, slow),
    pullRequest: async (input) => request.pullRequest(input, slow),
    pullRequestDiscussion: async (input) => request.pullRequestDiscussion(input, slow),
    writePullRequest: async (input) => request.writePullRequest(input, noDeadline),
    checkDetail: async (input) => request.checkDetail(input, slow),
    pullRequestChoices: async (input) => request.pullRequestChoices(input, slow),
    pushPlan: async (input) => request.pushPlan(input, slow),
    pushBranch: async (input) => request.pushBranch(input, noDeadline),
    createPullRequest: async (input) => request.createPullRequest(input, noDeadline),
    pullRequestNews: async (input) => request.pullRequestNews(input, slow),
    seePullRequest: async (input) => request.seePullRequest(input),
  } satisfies Partial<DesktopApi>;
}

export function desktopRequests(request: Requests): Omit<DesktopApi, "subscribe"> {
  return {
    ...actions(request),
    ...hostSettings(request),
    ...reviews(request),
    arena: async (input) => request.arena(input, noDeadline),
    arenas: async () => request.arenas(),
    categories: async (patch) => request.categories(patch, patch ? noDeadline : undefined),
    connect: async () => request.connect(undefined, { maxRequestTime: 60_000 }),
    profiles: async () => request.profiles(),
    sessions: async (query) => request.sessions(query),
    searchTranscripts: async (query) => request.searchTranscripts(query),
    detail: async (id) => request.detail(id),
    resolveDir: async (input) => request.resolveDir(input),
    hostLatency: async () => request.hostLatency(),
    appIcon: async (icon) => request.appIcon(icon),
    listFiles: async (cwd) => request.listFiles(cwd),
    listFolder: async (input) => request.listFolder(input),
    fileChanges: async (input) => request.fileChanges(input),
    previewFile: async (input) => request.previewFile(input),
    branchReview: async (input) => request.branchReview(input),
    branchDiff: async (input) => request.branchDiff(input),
    gitStatus: async (input) => request.gitStatus(input),
    usage: async (input) => request.usage(input, { maxRequestTime: 60_000 }),
    hostInfo: async () => request.hostInfo(),
    groups: async () => request.groups(),
    catalog: async () => request.catalog(),
    providerStatus: async () => request.providerStatus(),
    updateProvider: async (provider) => request.updateProvider(provider, noDeadline),
    pending: async () => request.pending(),
    version: async () => request.version(),
    checkUpdates: async () => request.checkUpdates(undefined, { maxRequestTime: 60_000 }),
  };
}
