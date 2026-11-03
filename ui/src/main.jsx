import { render } from "preact"
import { App, NoSession } from "./app.jsx"
import { takeToken } from "./api.js"
import "./app.css"

render(takeToken() ? <App /> : <NoSession />, document.getElementById("app"))
