local function warn(message)
  vim.notify("OpenCodeSend: " .. message, vim.log.levels.WARN)
end

local function run(argv, stdin)
  local ok, job = pcall(vim.system, argv, { stdin = stdin, timeout = 2000 })
  if ok then
    local result = job:wait()
    if result.code == 0 then return result.stdout end
  end
end

local function tmux(args, stdin)
  return run(vim.list_extend({ "tmux" }, args), stdin)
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

local function paste(pane, chat, tty, text)
  local buffer = ("opencode-nvim-%d-%s"):format(vim.fn.getpid(), tostring(vim.uv.hrtime()))
  if not tmux({ "load-buffer", "-b", buffer, "-" }, text) then
    return warn("could not load the tmux paste buffer.")
  end

  -- -p only wraps input if the pane has enabled bracketed paste. Check in
  -- tmux immediately before writing, and never fall back to unbracketed input.
  local guard = "#{&&:#{==:#{pane_id}," .. pane .. "},#{==:#{@opencode-session}," .. chat
    .. "},#{==:#{pane_tty},/dev/" .. tty .. "},#{==:#{pane_dead},0},#{==:#{pane_in_mode},0},#{==:#{bracket_paste_flag},1}}"
  local command = "paste-buffer -dprS -b " .. buffer .. " -t " .. pane
  local result = tmux({ "if-shell", "-F", "-t", pane, guard, command, "display-message -p blocked" })
  if result ~= "" then
    tmux({ "delete-buffer", "-b", buffer })
    warn("linked chat is no longer ready for paste; reopen Review changes from that chat.")
  end
end

local function send(first, last)
  local server, source = vim.env.TMUX, vim.env.TMUX_PANE
  local format = "#{@opencode-target}" .. (first and " #{@opencode-review-root}" or "")
  local lookup = { "display-message", "-p", "-t", source, format }
  local link = server and source and source:match("^%%%d+$") and tmux(lookup) or ""
  local pane, chat, pid, marker =
    link:match("^(%%%d+) ([%w_-]+ (%d+))" .. (first and " ([%w_-]*)" or "") .. "\n$")
  if not pane or pane == source then
    return warn("no linked chat; open Review changes from the OpenCode chat in tmux.")
  end
  local process = tonumber(pid)
  if not process or process < 1 or process > 2147483647 then
    return warn("linked OpenCode process has exited; reopen Review changes from the chat.")
  end

  local target = tmux({ "display-message", "-p", "-t", pane, "#{@opencode-session} #{pane_tty}" })
  local tty = target and target:match("^" .. vim.pesc(chat) .. " /dev/([%w/_%-]+)\n$")
  if not tty then
    return warn("linked chat has changed; reopen Review changes from that chat.")
  end

  local text
  if first then
    text = reference(marker, first, last)
    if not text then return end
  end

  vim.ui.input({ prompt = text and "OpenCode comment (optional): " or "OpenCode message: " }, function(message)
    if message == nil then return end
    if unsafe(message) then return warn("message contains unsafe control characters.") end
    local draft = message:find("%S") and (text and message .. "\n" .. text or message) or text
    if not draft then return end
    if vim.env.TMUX ~= server or vim.env.TMUX_PANE ~= source or tmux(lookup) ~= link then
      return warn("linked chat changed while composing; draft not pasted.")
    end

    -- tmux may report the wrapper, not the OpenCode process reading the tty.
    local status = run({ "ps", "-p", pid, "-o", "tty=,pgid=,tpgid=,comm=" }) or ""
    local device, group, foreground, executable = status:match("^%s*(%S+)%s+(%d+)%s+(%d+)%s+(.-)%s*$")
    if not device or device:gsub("^/dev/", "") ~= tty or group ~= foreground or tonumber(group) < 1
      or executable:match("[^/]+$") ~= "opencode" then
      return warn("linked OpenCode process is not in the foreground of the target pane.")
    end
    paste(pane, chat, tty, draft)
  end)
end

vim.api.nvim_create_user_command("OpenCodeSend", function(cmd)
  if cmd.range == 0 then return send() end
  send(cmd.line1, cmd.line2)
end, { range = true, desc = "Paste into the linked OpenCode draft" })

vim.keymap.set("n", "<leader>os", function() send() end, { desc = "Paste message into OpenCode draft" })
vim.keymap.set("x", "<leader>os", function()
  send(vim.fn.getpos("v")[2], vim.fn.getpos(".")[2])
end, { desc = "Paste comment and file reference into OpenCode draft" })
