---
"@dwk/activitypub": patch
---

An alarm that wakes the actor's Durable Object now always knows the actor's addresses. Before, two things could fail when no request came first: an open app missed the live update of a quote that its author had just permitted, and a push alert for a quote came late or not at all.
