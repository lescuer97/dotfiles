local api, uv = vim.api, vim.uv
local M = {}

local function warn(message)
	vim.notify(message, vim.log.levels.WARN)
end

local function matches(message, data)
	if type(data) ~= "table" or vim.tbl_count(data) ~= 4 then
		return false
	end
	if
		data.requestId ~= message.requestId
		or data.action ~= message.action
		or data.orchestratorId ~= message.orchestratorId
	then
		return false
	end
	local field = message.action == "orchestrator.ping" and "online" or "accepted"
	return data[field] == true or (type(data.error) == "string" and data.error ~= "")
end

local unavailable = "Comment not sent. Check :OrchestratorStatus or reopen Neovim from Pi."

local function linux_peer_check()
	-- These Linux ABIs use the asm-generic SOL_SOCKET and SO_PEERCRED values.
	local arch = jit and jit.arch
	if arch ~= "x64" and arch ~= "x86" and arch ~= "arm64" and arch ~= "arm" then
		return
	end
	local SOL_SOCKET, SO_PEERCRED = 1, 17
	local ffi = require("ffi")
	ffi.cdef([[
		int getsockopt(int sockfd, int level, int optname, void *optval, unsigned int *optlen);
		unsigned int geteuid(void);
	]])
	local getsockopt, geteuid = ffi.C.getsockopt, ffi.C.geteuid
	local cred_type = ffi.typeof("struct { int pid; unsigned int uid; unsigned int gid; }[1]")
	local size = ffi.sizeof(cred_type)
	return function(pipe)
		local fd = uv.fileno(pipe)
		if not fd then
			return false
		end
		local cred, len = cred_type(), ffi.new("unsigned int[1]", size)
		return getsockopt(fd, SOL_SOCKET, SO_PEERCRED, cred, len) == 0 and len[0] == size and cred[0].uid == geteuid()
	end
end

-- One request per pipe. Never retry a comment after a lost acknowledgement.
local function request(path, peer_check, message, done)
	message.requestId = ("%d-%d"):format(uv.os_getpid(), uv.hrtime())
	local ok, frame = pcall(vim.json.encode, message)
	if not ok or #frame >= 65536 then
		return done(nil, "Invalid or oversized request (64 KiB maximum)")
	end
	local abstract = path:byte(1) == 0
	if abstract and (not peer_check or not uv.pipe_connect2) then
		return done(nil, unavailable)
	end

	local pipe, timer = uv.new_pipe(false), uv.new_timer()
	local reply = ""
	local notify = vim.schedule_wrap(done)
	local function finish(result, err)
		if pipe:is_closing() then
			return
		end
		timer:close()
		pipe:close()
		notify(result, err)
	end
	timer:start(5000, 0, finish)
	local function connected(err)
		if err or pipe:is_closing() then
			return finish(nil, unavailable)
		end
		-- Authenticate the peer on the exact connection before disclosing even the ID.
		if abstract then
			local checked, same_uid = pcall(peer_check, pipe)
			if not checked or not same_uid then
				return finish(nil, unavailable)
			end
		end
		pipe:read_start(function(read_err, chunk)
			if read_err or not chunk or #reply + #chunk > 65536 then
				return finish()
			end
			reply = reply .. chunk
			local newline = reply:find("\n", 1, true)
			if newline then
				local valid, data = pcall(vim.json.decode, reply)
				finish(valid and newline == #reply and matches(message, data) and data or nil)
			end
		end)
		pipe:write(frame .. "\n", function(write_err)
			if write_err then
				finish()
			end
		end)
	end
	local connecting
	if abstract then
		connecting = uv.pipe_connect2(pipe, path, { no_truncate = true }, connected)
	else
		connecting = pipe:connect(path, connected)
	end
	if not connecting then
		finish(nil, unavailable)
	end
end

local function ping(send, id, done)
	send({ action = "orchestrator.ping", orchestratorId = id }, done)
end

local function capture(root, opts)
	local first, last = vim.fn.getpos("'<"), vim.fn.getpos("'>")
	if opts.range == 0 or first[2] ~= opts.line1 or last[2] ~= opts.line2 then
		return nil, "Use the current visual selection"
	end
	local mode = vim.fn.visualmode()
	if mode ~= "v" and mode ~= "V" then
		return nil, "Select characters or whole lines"
	end
	local file = api.nvim_buf_get_name(0)
	if vim.bo.buftype ~= "" or not vim.startswith(file, root) or uv.fs_realpath(file) ~= file then
		return nil, "Select a file inside the launch checkout"
	end
	local region = { type = mode, exclusive = vim.o.selection == "exclusive" }
	local spans = vim.fn.getregionpos(first, last, region)
	local text = table.concat(vim.fn.getregion(first, last, region), "\n")
	if #spans == 0 or text == "" then
		return nil, "Select nonempty text"
	end
	local a, b = spans[1][1], spans[#spans][2]
	-- getregionpos includes the last byte. The protocol uses an exclusive end.
	return {
		file = { name = vim.fs.basename(file), path = file:sub(#root + 1) },
		selection = {
			startLine = a[2],
			startColumn = math.max(1, a[3]),
			endLine = b[2],
			endColumn = b[3] + 1,
			text = text,
		},
	}
end

local function compose(send_request, message)
	local range = message.selection
	local buf = api.nvim_create_buf(false, true)
	vim.bo[buf].bufhidden = "wipe"
	local width = math.min(76, vim.o.columns - 4)
	local height = math.max(1, math.min(5, vim.o.lines - 5))
	local win = api.nvim_open_win(buf, true, {
		relative = "editor",
		row = math.floor((vim.o.lines - height) / 2) - 1,
		col = math.floor((vim.o.columns - width) / 2) - 1,
		width = width,
		height = height,
		border = "rounded",
		style = "minimal",
		title = (" %s · %s · L%d–%d "):format(
			message.packageId or "General",
			message.file.path,
			range.startLine,
			range.endLine
		),
		footer = " Enter send · Esc cancel ",
	})
	local function close()
		if api.nvim_get_current_win() == win then
			vim.cmd.stopinsert()
		end
		api.nvim_win_close(win, true)
	end
	local function send()
		if not vim.bo[buf].modifiable then
			return
		end
		message.comment = table.concat(api.nvim_buf_get_lines(buf, 0, -1, false), "\n")
		if vim.trim(message.comment) == "" then
			return warn("Enter a comment")
		end
		vim.bo[buf].modifiable = false
		local function received(reply, err)
			if not api.nvim_win_is_valid(win) or api.nvim_win_get_buf(win) ~= buf then
				return
			end
			if reply and reply.accepted == true then
				close()
				vim.notify("Added to orchestrator draft")
			else
				vim.bo[buf].modifiable = true
				local reason = reply and "Comment rejected. Check the selection and work package."
					or "No acknowledgement. Check the draft before retrying."
				warn(err or reason)
			end
		end
		-- Verify the destination before sending any selected text.
		ping(send_request, message.orchestratorId, function(reply)
			if not api.nvim_win_is_valid(win) or api.nvim_win_get_buf(win) ~= buf then
				return
			end
			if not reply or not reply.online then
				return received(nil, unavailable)
			end
			send_request(message, received)
		end)
	end
	vim.keymap.set({ "n", "i" }, "<CR>", send, { buffer = buf })
	vim.keymap.set({ "n", "i" }, "<Esc>", function()
		if vim.bo[buf].modifiable then
			close()
		end
	end, { buffer = buf })
	vim.cmd.startinsert()
end

function M.setup(id, path, package_id)
	local peer_check
	if path:sub(1, 1) == "@" and uv.os_uname().sysname == "Linux" then
		path = "\0" .. path:sub(2)
		local ok, check = pcall(linux_peer_check)
		peer_check = ok and check or nil
	end
	local function send(message, done)
		request(path, peer_check, message, done)
	end
	local root = uv.cwd() .. "/"
	api.nvim_create_user_command("OrchestratorStatus", function()
		ping(send, id, function(reply)
			vim.notify(reply and reply.online == true and "Orchestrator online" or "Orchestrator offline")
		end)
	end, {})
	api.nvim_create_user_command("OrchestratorComment", function(opts)
		local message, err = capture(root, opts)
		if not message then
			return warn(err)
		end
		message.action = "orchestrator.comment"
		message.orchestratorId = id
		message.packageId = package_id
		compose(send, message)
	end, { range = true })
	vim.keymap.set(
		"x",
		"<leader>oc",
		":OrchestratorComment<CR>",
		{ silent = true, desc = "Comment on selection in orchestrator" }
	)
end

return M
