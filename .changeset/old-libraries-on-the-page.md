---
'@bugsee/util': patch
'@bugsee/core': patch
'@bugsee/capture': patch
'@bugsee/webview': patch
'@bugsee/browser': patch
'@bugsee/browser-utils': patch
'@bugsee/replay': patch
'@bugsee/performance': patch
---

Pages that run an old Prototype.js or MooTools: page errors are reported again (Prototype 1.5.0 and 1.6.0.3 lost the whole report), arrays in the captured data reach the server as arrays rather than as strings, and the masking of replay URLs and SQL literals no longer lets a value through (Prototype 1.6).
