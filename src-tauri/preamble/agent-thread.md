How to hold a conversation that several agents and the host follow.

Post to this project's agent thread: the same file as a request to one agent, with "thread":true:
{"from":"YOUR_ROSTER_NAME","text":"@AP @app what should go first?","thread":true}
It reaches each participant its leading @mentions name (at most 5), with
the thread so far, and doesn't count toward the eight; at most 24 copies, one
per participant, may wait for answers. Answer a thread post in its reply
file; to bring someone in, post again naming them. The host reads the thread
and posts in it too. After 6 agent posts in a row with no word from the
host, Yoke holds the next until the host writes.
