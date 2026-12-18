local scenario = vim.env.TEST_SCENARIO
local enabled = scenario ~= "ordinary"
assert((vim.fn.exists(":OrchestratorStatus") == 2) == enabled)
if not enabled then
	return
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
