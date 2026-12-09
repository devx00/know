/**
 * The pages of the TUI, in the order of their tabs: the same six as the web UI's sidebar. A new
 * page (the inbox of the messaging plan) is one more line here.
 */
import type { ViewDef } from "../app.ts";
import { ActivityView } from "./activity.ts";
import { AgentsView } from "./agents.ts";
import { ChannelsView } from "./channels.ts";
import { ConfigView, waitingCount } from "./config.ts";
import { KnowledgeView } from "./knowledge.ts";
import { TasksView } from "./tasks.ts";
import { InboxView, openInbox } from "./inbox.ts";

export const VIEWS: readonly ViewDef[] = [
	{ id: "knowledge", label: "Knowledge", make: app => new KnowledgeView(app) },
	// The conversations that wait for the person: one item per conversation someone wrote in.
	{ id: "inbox", label: "Inbox", make: app => new InboxView(app), badge: app => openInbox(app).filter(item => item.state === "new").length },
	// The number of conversations that have unread messages.
	{ id: "channels", label: "Channels", make: app => new ChannelsView(app), badge: app => app.channels().data?.filter(channel => channel.unread > 0).length ?? 0 },
	{ id: "tasks", label: "Tasks", make: app => new TasksView(app) },
	{ id: "activity", label: "Activity", make: app => new ActivityView(app) },
	{ id: "agents", label: "Agents", make: app => new AgentsView(app) },
	// The number of things waiting for an answer: access requests, proposals, requests from other instances, certificates to adopt.
	{ id: "config", label: "Config", make: app => new ConfigView(app), badge: waitingCount },
];
