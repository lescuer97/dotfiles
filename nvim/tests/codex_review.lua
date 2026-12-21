local api = vim.api
vim.env.NVIM_CODEX_PACKAGE = "sample WP2"
vim.env.NVIM_CODEX_THREAD = "thread-review-test"
vim.g.mapleader = " "
vim.opt.runtimepath:prepend(vim.uv.cwd() .. "/nvim/.config/nvim")

local requests, notification, comment = {}, nil, "Please fix this"
vim.notify = function(message)
	notification = message
end
vim.ui.input = function(_, callback)
	callback(comment)
end
vim.system = function(argv, opts, callback)
	table.insert(requests, { argv = argv, opts = opts, callback = callback })
end

dofile(vim.uv.cwd() .. "/nvim/.config/nvim/plugin/codex_review.lua")
assert(vim.fn.maparg(" or", "n") == "" and vim.fn.maparg(" os", "n") == "")
vim.cmd.edit("nvim/tests/orchestrator.lua")
api.nvim_buf_set_lines(0, 0, -1, false, { "local answer = 42", "return answer" })
local source = api.nvim_get_current_buf()
local function keys(input)
	api.nvim_feedkeys(api.nvim_replace_termcodes(input, true, false, true), "mx", false)
	assert(api.nvim_get_current_buf() == source)
end

-- Two submits, even with the first in flight. No selected code or previous notes.
keys("gg0v5l<Space>oc")
assert(#requests == 1)
assert(vim.deep_equal(requests[1].argv, {
	"codex", "queue", "--thread", "thread-review-test", "--message",
	"Review comment for sample WP2\nnvim/tests/orchestrator.lua:1:1–1:7\nPlease fix this",
}))
comment = "Second note"
keys("ggVj<Space>oc")
assert(#requests == 2)
assert(requests[2].argv[6] == "Review comment for sample WP2\nnvim/tests/orchestrator.lua:1:1–2:14\nSecond note")
requests[1].callback({ code = 0 })
assert(vim.wait(1000, function() return notification == "Comment queued" end))
requests[2].callback({ code = 1, stderr = "offline" })
assert(vim.wait(1000, function() return notification:match("offline.*Second note") ~= nil end))

comment = nil
keys("ggV<Space>oc")
comment = "  "
keys("ggV<Space>oc")
assert(#requests == 2, "cancellation, blank input or failure triggered an extra request")
print("codex_review: ok")
