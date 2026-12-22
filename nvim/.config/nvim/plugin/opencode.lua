local function warn(message)
  vim.notify("OpenCodeQueue: " .. message, vim.log.levels.WARN)
end

local function tmux(args)
  local ok, job = pcall(vim.system, vim.list_extend({ "tmux" }, args), { timeout = 2000 })
  if ok then
    local result = job:wait()
    if result.code == 0 then return result.stdout end
  end
end

local function unsafe(text)
  return text:find("[%z\001-\008\010-\031\127]") or text:find("\194[\128-\159]")
end

local function relative_to(path, root)
  local prefix = root:gsub("/+$", "") .. "/"
  if path:sub(1, #prefix) == prefix and #path > #prefix then
    return path:sub(#prefix + 1)
  end
end

local function reference(marker, first, last)
  local file = vim.api.nvim_buf_get_name(0)
  if file == "" then return warn("buffer has no file name.") end
  if unsafe(file) or file:find("\t", 1, true) then
    return warn("file name contains unsafe control characters.")
  end

  local encoded = marker:gsub("-", "+"):gsub("_", "/")
  local ok, root = pcall(vim.base64.decode, encoded .. string.rep("=", -#encoded % 4))
  local canonical_root = ok and root:sub(1, 1) == "/" and not root:find("%z") and vim.uv.fs_realpath(root)
  if not canonical_root then return warn("linked review worktree is unavailable.") end

  local relative = relative_to(file, root) or relative_to(file, canonical_root)
  local resolved, _, err = vim.uv.fs_realpath(file)
  if err == "ENOENT" and not vim.uv.fs_lstat(file) then
    -- A new or deleted file can still be referenced if its parent is in the worktree.
    local parent = vim.uv.fs_realpath(vim.fs.dirname(file))
    if parent then resolved = parent:gsub("/+$", "") .. "/" .. vim.fs.basename(file) end
  end
  if not relative or not resolved or not relative_to(resolved, canonical_root) then
    return warn("file is outside the linked review worktree or could not be resolved.")
  end

  if first > last then first, last = last, first end
  return relative .. ":" .. first .. (first == last and "" or "-" .. last) .. "\n"
end

local queue_errors = {
  unlinked = "linked chat has changed; reopen Review changes from that chat.",
  invalid = "queue rejected the request.",
  api = "OpenCode did not acknowledge the queue request; check the queue before trying again.",
}

local function enqueue(path, session_id, text)
  local line = vim.json.encode({ sessionID = session_id, text = text }) .. "\n"
  if #line > 16 * 1024 then return warn("message is too large to queue.") end

  local channel, done
  local no_ack = "no queue acknowledgement; check the queue before trying again."
  local function finish(error)
    if done then return end
    done = true
    if channel then pcall(vim.fn.chanclose, channel) end
    if error then return warn(error) end
    vim.notify("OpenCodeQueue: message queued.", vim.log.levels.INFO)
  end

  local reply = ""
  local connected, id = pcall(vim.fn.sockconnect, "pipe", path, {
    on_data = function(_, data)
      if done then return end
      if #data == 1 and data[1] == "" then return finish(no_ack) end
      reply = reply .. table.concat(data, "\n")
      if #reply > 256 then return finish(no_ack) end
      if not reply:find("\n", 1, true) then return end
      local body = reply:match("^([^\n]+)\n$")
      if not body then return finish(no_ack) end
      local decoded, ack = pcall(vim.json.decode, body)
      if not decoded or type(ack) ~= "table" then return finish(no_ack) end
      if ack.ok == true then return finish() end
      finish(queue_errors[ack.error] or no_ack)
    end,
  })
  if not connected or id <= 0 then
    return warn("queue socket is unavailable; reopen Review changes from the OpenCode chat.")
  end
  channel = id
  local sent, bytes = pcall(vim.fn.chansend, channel, line)
  if not sent or bytes ~= #line then return finish(no_ack) end
  vim.defer_fn(function() finish(no_ack) end, 7000)
end

local function queue(first, last)
  local server, source = vim.env.TMUX, vim.env.TMUX_PANE
  local format = "#{@opencode-review-root} #{@opencode-queue}"
  local lookup = { "display-message", "-p", "-t", source, format }
  local link = server and source and source:match("^%%%d+$") and tmux(lookup) or ""
  local marker, session_id, path = link:match("^([%w_-]+) ([%w_-]+) ([^\n]*)\n$")
  if not session_id then
    return warn("no linked chat; open Review changes from the OpenCode chat in tmux.")
  end
  if path:sub(1, 1) ~= "/" or unsafe(path) or #path > 103 then
    return warn("queue socket is unavailable; reopen Review changes from the OpenCode chat.")
  end

  local text
  if first then
    text = reference(marker, first, last)
    if not text then return end
  end

  vim.ui.input({ prompt = text and "OpenCode comment (optional): " or "OpenCode message: " }, function(message)
    if message == nil then return end
    if unsafe(message) then return warn("message contains unsafe control characters.") end
    local body = message:find("%S") and (text and message .. "\n" .. text or message) or text
    if not body then return end
    if vim.env.TMUX ~= server or vim.env.TMUX_PANE ~= source or tmux(lookup) ~= link then
      return warn("linked chat changed while composing; nothing was queued.")
    end
    enqueue(path, session_id, body)
  end)
end

vim.api.nvim_create_user_command("OpenCodeQueue", function(cmd)
  if cmd.range == 0 then return queue() end
  queue(cmd.line1, cmd.line2)
end, { range = true, desc = "Queue a message in the linked OpenCode chat" })

vim.keymap.set("n", "<leader>oq", function() queue() end, { desc = "Queue message in OpenCode" })
vim.keymap.set("x", "<leader>oq", function()
  queue(vim.fn.getpos("v")[2], vim.fn.getpos(".")[2])
end, { desc = "Queue comment and file reference in OpenCode" })
