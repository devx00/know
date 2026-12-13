/**
 * The pages of the TUI, in the order of their tabs: the web UI's eight, with the inbox second. A
 * new page is one more line here.
 */
import { asksPerson } from "@know/protocol";
import type { ViewDef } from "../app.ts";
import { ActivityView } from "./activity.ts";
import { AgentsView } from "./agents.ts";
import { ChannelsView } from "./channels.ts";
import { ConfigView, waitingCount } from "./config.ts";
import { KnowledgeView } from "./knowledge.ts";
import { PeopleView, pendingPeople } from "./people.ts";
import { TasksView } from "./tasks.ts";
import { InboxView, openInbox } from "./inbox.ts";

export const VIEWS: readonly ViewDef[] = [
	{ id: "knowledge", label: "Knowledge", make: app => new KnowledgeView(app) },
	// The conversations that wait for the person: one item per conversation someone wrote in. What
	// knowd marks as shown rather than asked is listed on the page, and counted here as nothing.
	{ id: "inbox", label: "Inbox", make: app => new InboxView(app), badge: app => openInbox(app).filter(item => item.state === "new" && asksPerson(item)).length },
	// The number of conversations that have unread messages.
	{ id: "channels", label: "Channels", make: app => new ChannelsView(app), badge: app => app.channels().data?.filter(channel => channel.unread > 0).length ?? 0 },
	{ id: "tasks", label: "Tasks", make: app => new TasksView(app) },
	{ id: "activity", label: "Activity", make: app => new ActivityView(app) },
	{ id: "agents", label: "Agents", make: app => new AgentsView(app) },
	// Everyone and every instance this one knows; the count is what waits for an answer there.
	{ id: "people", label: "People", make: app => new PeopleView(app), badge: pendingPeople },
	// The number of things waiting for an answer: access requests, proposals, requests from other instances, certificates to adopt.
	{ id: "config", label: "Config", make: app => new ConfigView(app), badge: waitingCount },
];
