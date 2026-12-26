//! The websites the user lets an extension run on: everywhere but on some, or only on some.
//!
//! These rules only ever take away: what is left is still held to what the manifest asked for. A rule names a website and
//! covers everything under it (`example.com` covers `www.example.com`); of several rules the one that names the site most
//! closely decides, so `docs.example.com` can stand apart from `example.com`.
//!
//! What counts is the page the user is on. An extension allowed on a page also reaches the frames and requests that page is
//! made of, whatever servers they come from, and one kept off a page sees none of them.

use crate::match_pattern::{ParsedUrl, split_url};
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// The name `file:` pages go by in a rule, since they have no host.
pub const FILES: &str = "file://";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SiteChoice {
    On,
    /// Only after the user clicks the extension's button there, until the tab leaves the site.
    Click,
    Off,
}

impl SiteChoice {
    pub fn as_str(self) -> &'static str {
        match self {
            SiteChoice::On => "on",
            SiteChoice::Click => "click",
            SiteChoice::Off => "off",
        }
    }

    pub fn parse(s: &str) -> Option<SiteChoice> {
        [SiteChoice::On, SiteChoice::Click, SiteChoice::Off].into_iter().find(|c| c.as_str() == s)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SiteRules {
    /// The extension runs only where a rule says so; otherwise everywhere but where one says not to.
    pub only_listed: bool,
    /// `host` or `host:port`, lowercase and in ASCII, or [`FILES`].
    pub sites: BTreeMap<String, SiteChoice>,
    /// Counts the user's edits, for the browser to tell an older answer from a newer one. Kept, never used here.
    pub revision: u64,
}

impl SiteRules {
    /// `{ onlyListed, sites: { "<site>": "on" | "click" | "off" }, revision }`. What it cannot read it leaves out.
    pub fn from_json(v: &Value) -> SiteRules {
        SiteRules {
            only_listed: v.get("onlyListed").and_then(Value::as_bool).unwrap_or(false),
            sites: v
                .get("sites")
                .and_then(Value::as_object)
                .into_iter()
                .flatten()
                .filter_map(|(site, choice)| Some((site.to_ascii_lowercase(), SiteChoice::parse(choice.as_str()?)?)))
                .collect(),
            revision: v.get("revision").and_then(Value::as_u64).unwrap_or(0),
        }
    }

    pub fn to_json(&self) -> Value {
        let sites: serde_json::Map<String, Value> = self.sites.iter().map(|(site, c)| (site.clone(), json!(c.as_str()))).collect();
        json!({ "onlyListed": self.only_listed, "sites": sites, "revision": self.revision })
    }

    /// The rule that covers `url`, if any does.
    pub fn rule_for(&self, url: &str) -> Option<SiteChoice> {
        if self.sites.is_empty() {
            return None;
        }
        let url = governed(url)?;
        if url.scheme == "file" {
            return self.sites.get(FILES).copied();
        }
        let port = url.port.unwrap_or(if matches!(url.scheme.as_str(), "https" | "wss") { 443 } else { 80 });
        let host = url.host.trim_end_matches('.');
        let mut site = host;
        loop {
            if let Some(choice) = self.sites.get(&format!("{site}:{port}")).or_else(|| self.sites.get(site)) {
                return Some(*choice);
            }
            site = parent_site(site)?;
        }
    }

    /// What the rules say of a page. An address that is no website's (the extension's own pages, `about:`) is not theirs to
    /// decide.
    pub fn choice_for(&self, url: &str) -> SiteChoice {
        if governed(url).is_none() {
            return SiteChoice::On;
        }
        self.rule_for(url).unwrap_or(if self.only_listed { SiteChoice::Off } else { SiteChoice::On })
    }

    /// What the rules say of the cookies `url`'s host has. All its ports share them, so rules for any of those count, and one
    /// that is off keeps the extension from them.
    pub fn choice_for_cookies(&self, url: &str) -> SiteChoice {
        let Some(host) = governed(url).map(|u| u.host.trim_end_matches('.').to_string()) else {
            return SiteChoice::On;
        };
        let on_ports: Vec<SiteChoice> = self
            .sites
            .iter()
            .filter(|(site, _)| {
                site.strip_prefix(&host)
                    .and_then(|rest| rest.strip_prefix(':'))
                    .is_some_and(|port| port.bytes().all(|b| b.is_ascii_digit()))
            })
            .map(|(_, choice)| *choice)
            .collect();
        [SiteChoice::Off, SiteChoice::Click, SiteChoice::On]
            .into_iter()
            .find(|choice| on_ports.contains(choice))
            .unwrap_or_else(|| self.choice_for(url))
    }

    /// What the rules say of `url`, a frame of `page` or something it asked for. The page decides; a rule for the frame's own
    /// site can only hold back more.
    pub fn choice_in_page(&self, page: Option<&str>, url: &str) -> SiteChoice {
        let Some(page) = page.filter(|page| governed(page).is_some()) else {
            return self.choice_for(url);
        };
        match (self.choice_for(page), self.rule_for(url)) {
            (SiteChoice::Off, _) | (_, Some(SiteChoice::Off)) => SiteChoice::Off,
            (SiteChoice::Click, _) | (_, Some(SiteChoice::Click)) => SiteChoice::Click,
            _ => SiteChoice::On,
        }
    }
}

/// `url`, when it is one the rules are about.
fn governed(url: &str) -> Option<ParsedUrl> {
    split_url(url).filter(|u| match u.scheme.as_str() {
        "http" | "https" | "ws" | "wss" | "ftp" => !u.host.is_empty(),
        "file" => true,
        _ => false,
    })
}

/// The site above `site`: `example.com` for `www.example.com`. None above that, nor for an address of numbers.
fn parent_site(site: &str) -> Option<&str> {
    if site.starts_with('[') || site.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return None;
    }
    let (_, parent) = site.split_once('.')?;
    (parent.contains('.') || parent == "localhost").then_some(parent)
}

#[cfg(test)]
mod tests {
    use super::SiteChoice::{Click, Off, On};
    use super::*;

    fn rules(only_listed: bool, sites: &[(&str, SiteChoice)]) -> SiteRules {
        SiteRules { only_listed, sites: sites.iter().map(|(s, c)| (s.to_string(), *c)).collect(), revision: 0 }
    }

    #[test]
    fn everywhere_but_on_some() {
        let r = rules(false, &[("bank.com", Off), ("docs.google.com", On), ("google.com", Off), ("shop.test", Click)]);
        assert_eq!(r.choice_for("https://bank.com/account"), Off);
        assert_eq!(r.choice_for("https://www.bank.com/"), Off);
        assert_eq!(r.choice_for("https://notbank.com/"), On);
        assert_eq!(r.choice_for("https://bank.com.evil.test/"), On);
        assert_eq!(r.choice_for("https://mail.google.com/"), Off);
        assert_eq!(r.choice_for("https://docs.google.com/d/1"), On, "the closest rule decides");
        assert_eq!(r.choice_for("https://shop.test/"), Click);
        assert_eq!(r.choice_for("https://BANK.com./"), Off);
    }

    #[test]
    fn only_on_some() {
        let r = rules(true, &[("youtube.com", On), ("music.youtube.com", Off)]);
        assert_eq!(r.choice_for("https://www.youtube.com/watch?v=1"), On);
        assert_eq!(r.choice_for("https://music.youtube.com/"), Off);
        assert_eq!(r.choice_for("https://example.com/"), Off);
        assert_eq!(r.choice_for("file:///home/a.html"), Off);
        assert_eq!(rules(true, &[(FILES, On)]).choice_for("file:///home/a.html"), On);
        for own in ["chrome-extension://abc/popup.html", "moz-extension://abc/x", "about:blank", "data:text/html,x"] {
            assert_eq!(r.choice_for(own), On, "{own}");
        }
    }

    #[test]
    fn the_page_decides_for_what_it_is_made_of() {
        let only = rules(true, &[("youtube.com", On), ("tracker.test", Off)]);
        let youtube = Some("https://www.youtube.com/");
        assert_eq!(only.choice_in_page(youtube, "https://r1.googlevideo.com/v"), On);
        assert_eq!(only.choice_in_page(youtube, "https://a.tracker.test/x"), Off);
        assert_eq!(only.choice_in_page(Some("https://news.test/"), "https://www.youtube.com/embed/1"), Off);
        assert_eq!(only.choice_in_page(None, "https://r1.googlevideo.com/v"), Off, "with no page, the address itself");
        assert_eq!(only.choice_in_page(Some("chrome-extension://abc/"), "https://r1.googlevideo.com/v"), Off);

        let but = rules(false, &[("bank.com", Off), ("shop.test", Click)]);
        assert_eq!(but.choice_in_page(Some("https://bank.com/"), "https://cdn.test/a.js"), Off);
        assert_eq!(but.choice_in_page(Some("https://news.test/"), "https://bank.com/widget"), Off);
        assert_eq!(but.choice_in_page(Some("https://shop.test/"), "https://cdn.test/a.js"), Click);
        assert_eq!(but.choice_in_page(Some("https://news.test/"), "https://cdn.test/a.js"), On);
    }

    #[test]
    fn ports_and_addresses_of_numbers() {
        let r = rules(false, &[("localhost:3000", Off), ("127.0.0.1", Off), ("0.1", Off), ("[::1]", Off), ("com", Off)]);
        assert_eq!(r.choice_for("http://localhost:3000/"), Off);
        assert_eq!(r.choice_for("http://app.localhost:3000/"), Off);
        assert_eq!(r.choice_for("http://localhost:8080/"), On);
        assert_eq!(r.choice_for("http://127.0.0.1:9/"), Off);
        assert_eq!(r.choice_for("http://10.0.0.1/"), On);
        assert_eq!(r.choice_for("http://[::1]:80/"), Off);
        assert_eq!(r.choice_for("https://example.com/"), On, "a rule names a website, never a whole ending");
        assert_eq!(rules(false, &[("a.test:443", Off)]).choice_for("https://a.test/"), Off);
    }

    #[test]
    fn cookies_know_no_port() {
        let r = rules(false, &[("localhost:3000", Off), ("a.test", Off), ("127.0.0.1:81", On)]);
        assert_eq!(r.choice_for_cookies("http://localhost/"), Off);
        assert_eq!(r.choice_for_cookies("http://a.test/"), Off);
        assert_eq!(r.choice_for_cookies("http://b.test/"), On);
        let only = rules(true, &[("localhost:3000", On), ("app.test:1", On), ("app.test:2", Off)]);
        assert_eq!(only.choice_for_cookies("http://localhost/"), On);
        assert_eq!(only.choice_for_cookies("http://app.test/"), Off);
        assert_eq!(only.choice_for_cookies("http://b.test/"), Off);
    }

    #[test]
    fn json_goes_there_and_back() {
        let r = SiteRules { revision: 7, ..rules(true, &[("a.com", On), ("b.com", Click), ("c.com", Off)]) };
        assert_eq!(SiteRules::from_json(&r.to_json()), r);
        assert_eq!(
            SiteRules::from_json(&json!({"sites": {"a.com": "maybe", "B.com": "off", "c.com": 3}})),
            rules(false, &[("b.com", Off)])
        );
        assert_eq!(SiteRules::from_json(&Value::Null), SiteRules::default());
    }
}
