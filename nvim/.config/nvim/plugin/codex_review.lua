-- Only the editor launched by !review has a destination.
local thread = vim.env.NVIM_CODEX_THREAD
if not thread or thread == "" then
	return
end
local package_id = vim.env.NVIM_CODEX_PACKAGE or ""
vim.env.NVIM_CODEX_THREAD = nil
vim.env.NVIM_CODEX_PACKAGE = nil

local root = vim.uv.cwd() .. "/"
local target = package_id ~= "" and package_id or root
vim.api.nvim_create_user_command("CodexComment", function(opts)
	local msg, err = require("custom.orchestrator").capture(root, opts)
	if not msg then
		return vim.notify(err, vim.log.levels.WARN)
	end
	local s = msg.selection
	local location = ("%s:%d:%d–%d:%d"):format(msg.file.path, s.startLine, s.startColumn, s.endLine, s.endColumn)
	vim.ui.input({ prompt = "Comment on " .. location .. " > " }, function(note)
		if not note or vim.trim(note) == "" then
			return
		end
		local text = ("Review comment for %s\n%s\n%s"):format(target, location, vim.trim(note))
		local argv = { "codex", "queue", "--thread", thread, "--message", text }
		local function failed(reason)
			vim.notify("Could not queue comment: " .. reason .. "\n" .. text, vim.log.levels.ERROR)
		end
		local ok, reason = pcall(vim.system, argv, { cwd = root, text = true }, vim.schedule_wrap(function(result)
			vim.cmd.redraw()
			if result.code ~= 0 then
				return failed(vim.trim(result.stderr or ""))
			end
			vim.notify("Comment queued")
		end))
		if not ok then
			failed(tostring(reason))
		end
	end)
end, { range = true })

vim.keymap.set("x", "<leader>oc", ":CodexComment<CR>", { desc = "Send selection comment to Codex" })
