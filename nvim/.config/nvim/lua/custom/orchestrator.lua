local api, uv = vim.api, vim.uv
local M = {}

-- One request per pipe. Never retry a comment after a lost acknowledgement.
local function request(path, message, done)
	local ok, frame = pcall(vim.json.encode, message)
	if not ok or #frame >= 65536 then
		return done(nil, "Invalid or oversized request (64 KiB maximum)")
	end

	local pipe, timer = uv.new_pipe(false), uv.new_timer()
	local reply = ""
	local notify = vim.schedule_wrap(done)
	local function finish(result)
		if pipe:is_closing() then
			return
		end
		timer:close()
		pipe:close()
		notify(result)
	end
	timer:start(5000, 0, finish)
	local connecting = pipe:connect(path, function(err)
		if err or pipe:is_closing() then
			return finish()
		end
		pipe:read_start(function(read_err, chunk)
			if read_err or not chunk or #reply + #chunk > 65536 then
				return finish()
			end
			reply = reply .. chunk
			if reply:find("\n", 1, true) then
				local valid, data = pcall(vim.json.decode, reply)
				finish(valid and type(data) == "table" and data or nil)
			end
		end)
		pipe:write(frame .. "\n", function(write_err)
			if write_err then
				finish()
			end
		end)
	end)
	if not connecting then
		finish()
	end
end

function M.setup(id, path)
	api.nvim_create_user_command("OrchestratorStatus", function()
		request(path, { action = "orchestrator.ping", orchestratorId = id }, function(reply)
			vim.notify(reply and reply.online == true and "Orchestrator online" or "Orchestrator offline")
		end)
	end, {})
end

return M
