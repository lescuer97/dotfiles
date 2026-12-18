local api = vim.api
local scenario = vim.env.TEST_SCENARIO
local enabled = scenario ~= "ordinary"
for _, name in ipairs({ "OrchestratorStatus", "OrchestratorComment" }) do
	assert((vim.fn.exists(":" .. name) == 2) == enabled, name)
end
assert((vim.fn.maparg(" oc", "x") ~= "") == enabled, "Visual mapping")
if not enabled then
	return
end
local function keys(input)
	api.nvim_feedkeys(api.nvim_replace_termcodes(input, true, false, true), "mx", false)
end
local message
vim.notify = function(value)
	message = value
end
local function expect(pattern)
	assert(
		vim.wait(6500, function()
			return message and message:match(pattern)
		end),
		pattern .. " got " .. tostring(message)
	)
	message = nil
end
if scenario == "status" or scenario == "missing" then
	if scenario == "status" then
		vim.cmd.OrchestratorStatus()
		expect("Orchestrator online")
		vim.cmd.OrchestratorStatus()
		expect("Orchestrator offline")
	end
	vim.cmd.OrchestratorStatus()
	expect("Orchestrator offline")
	return
end

vim.cmd("edit dir/a\\ b.txt")
vim.cmd("cd dir")
local source = api.nvim_get_current_win()
if scenario == "forward" then
	keys("gg0lvl:OrchestratorComment<CR>")
elseif scenario == "general" then
	keys("ggVj:OrchestratorComment<CR>")
else
	keys("gg02lvh<Space>oc")
end
local win = api.nvim_get_current_win()
assert(win ~= source and api.nvim_win_get_config(win).relative == "editor", "Expected comment float")
if scenario == "cancel" then
	keys("<Esc>")
	assert(api.nvim_get_current_win() == source)
	keys("gg0<C-v>j<Space>oc")
	expect("whole lines")
	vim.cmd("edit ../../outside.txt")
	keys("v<Space>oc")
	expect("launch checkout")
	vim.cmd("enew")
	keys("v<Space>oc")
	expect("launch checkout")
	return
end
if scenario == "oversized" then
	local text = string.rep("猫", 22000)
	api.nvim_buf_set_lines(0, 0, -1, false, { text })
	keys("<CR>")
	expect("oversized")
	assert(vim.bo.modifiable and api.nvim_get_current_line() == text)
	keys("<Esc>")
	return
end
keys("iPlease fix<CR><CR>")
if scenario == "offline" or scenario == "uncertain" or scenario == "stale" or scenario == "disappears" then
	expect(scenario == "uncertain" and "No acknowledgement" or "Comment not sent")
	assert(api.nvim_get_current_win() == win)
	assert(vim.bo.modifiable and api.nvim_get_current_line() == "Please fix")
	api.nvim_buf_set_lines(0, 0, -1, false, { "Please fix!" })
	assert(api.nvim_get_current_line() == "Please fix!")
	keys("<Esc>")
	assert(api.nvim_get_current_win() == source)
elseif scenario == "package" or scenario == "forward" then
	expect("Added to orchestrator draft")
	assert(api.nvim_get_current_win() == source)
else
	expect("Comment rejected")
	assert(vim.bo.modifiable and vim.api.nvim_get_current_line() == "Please fix")
	api.nvim_buf_set_lines(0, 0, -1, false, { "Updated" })
	keys("<CR>")
	expect("No acknowledgement")
	assert(vim.bo.modifiable and vim.api.nvim_get_current_line() == "Updated")
	keys("<Esc>")
end
