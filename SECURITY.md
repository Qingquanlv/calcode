# Security policy / 安全反馈

## Reporting privately

Please report issues affecting the current `main` branch through [GitHub private vulnerability reporting](https://github.com/Qingquanlv/calcode/security/advisories/new) when available. If the form is unavailable, open an issue titled **Private security contact requested** with no technical details. Wait for a maintainer to arrange a private channel before sharing details. Do not attach a proof of concept, logs, a database, or credentials to a public issue.

Include the affected commit, OS and client versions, the minimum steps using fictional data, expected behavior, actual impact and any workaround. If a credential was accidentally disclosed, revoke it with its provider. Redact the replacement too.

Examples include unexpected cross-project writes, untrusted renderer requests, disclosure of local credentials, or a repository event launching an agent outside its configured scope.

## 私下报告

请优先针对当前 `main` 分支，通过 [GitHub 私密漏洞报告](https://github.com/Qingquanlv/calcode/security/advisories/new) 提交。如果入口暂不可用，请仅创建标题为 **Private security contact requested** 的 Issue，等待维护者提供私密渠道。请勿在公开渠道附上漏洞细节、复现代码、日志、数据库或密钥。

请在私下报告中说明提交版本、系统和客户端版本、使用虚构数据的最小复现步骤、实际影响与可行的缓解办法。若凭据已经泄露，请立即在服务方撤销。跨项目误写、绕过 IPC 校验、泄露本地凭据或越权启动智能体等均可在此报告。
