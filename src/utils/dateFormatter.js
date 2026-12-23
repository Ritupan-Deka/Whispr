/**
 * Formatting utilities for timestamps in chat streams, contact cards, and status tags.
 */

export function formatTimestamp(timestamp) {
    if (!timestamp) return '';
    const date = new Date(timestamp);
    if (isNaN(date.getTime())) return '';
    // Compact time only — date dividers already show the day in the message stream
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function formatShortTime(timestamp) {
    if (!timestamp) return '';
    const date = new Date(timestamp);
    if (isNaN(date.getTime())) return '';

    const now = new Date();
    if (date.toDateString() === now.toDateString()) {
        return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    return date.toLocaleDateString([], { month: 'numeric', day: 'numeric' });
}

export function formatLastSeen(timestamp) {
    if (!timestamp) return 'Offline';
    const date = new Date(timestamp);
    if (isNaN(date.getTime())) return 'Offline';

    const diffSec = Math.floor((Date.now() - date.getTime()) / 1000);
    if (diffSec < 60) return 'Last seen just now';
    if (diffSec < 3600) return `Last seen ${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `Last seen ${Math.floor(diffSec / 3600)}h ago`;
    return `Last seen ${date.toLocaleDateString()}`;
}
