-- Only a palette choice starts Know. Each launch inherits the tab's host and environment.
local function command(id: string, label: string, icon: string, args: string)
	tern.command({
		id = id,
		title = label,
		icon = icon,
		run = function(cx)
			cx.layout:new_tab({ command = "know tern" .. args })
		end,
	})
end

command("open", "Open Know", "layers", "")
command("knowledge", "Knowledge", "layers", " --view knowledge")
command("inbox", "Inbox", "inbox", " --view inbox")
command("channels", "Messaging", "message", " --view channels")
command("tasks", "Tasks", "list-checks", " --view tasks")
command("activity", "Activity", "activity", " --view activity")
command("agents", "Directory", "users", " --view agents")
command("people", "People", "globe", " --view people")
command("config", "Settings", "settings", " --view config")
