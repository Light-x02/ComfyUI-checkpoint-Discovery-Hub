import { api } from "../../scripts/api.js";

export async function getJSON(url, options) {
    const response = await api.fetchApi(url, options);
    if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        const failure = new Error(error.message || `HTTP ${response.status} ${response.statusText}`);
        failure.status = response.status;
        failure.details = error;
        throw failure;
    }
    return response.json();
}

export const postJSON = (url, body, options) => getJSON(url, {
    ...options,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
});
