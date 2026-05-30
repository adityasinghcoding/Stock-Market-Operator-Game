import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import OperatorSim from "../operator_sim_v12.jsx";

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <OperatorSim />
  </StrictMode>
);
