-- Tern runs the command in the target host's login shell, not the installer's shell.
local workspace = 'env PATH="$HOME/.local/bin:$PATH" know tern'

tern.command({
	id = "open",
	title = "Open New Know Block",
	icon = "layers",
	run = function(cx)
		local pane = cx.session:focused()
		local launch = { command = workspace }
		if not pane or not cx.layout:split(pane, "right", launch) then
			cx.layout:new_tab(launch)
		end
	end,
})

local function page(id: string, label: string, icon: string)
	tern.command({
		id = id,
		title = label,
		icon = icon,
		run = function(cx)
			cx.layout:new_tab({ command = workspace .. " --view " .. id })
		end,
	})
end

page("knowledge", "Knowledge", "layers")
page("inbox", "Inbox", "inbox")
page("channels", "Messaging", "message")
page("tasks", "Tasks", "list-checks")
page("activity", "Activity", "activity")
page("agents", "Directory", "users")
page("people", "People", "globe")
page("config", "Settings", "settings")
